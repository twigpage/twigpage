import { DeletedSpace, DeleteSpaceQuery, Id, Ok, Space } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { z } from 'zod'
import { systemActor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { badRequest, conflict, notFound } from '../core/errors.ts'
import { chunks } from '../core/lists.ts'
import { lockTree } from '../core/locks.ts'
import { afterCursor } from '../core/outbox.ts'
import type { Api, Routes } from '../core/routes.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import { requireAdmin, roleOnTarget } from '../permissions/index.ts'
import { removePages } from './service.ts'

/**
 * Deleted spaces: nobody sees them or their pages any more (see `live` in `permissions`), but everything is still there.
 * Administrators restore such a space, or delete it for good.
 */

const PURGE_JOB = 'spaces.purge'
const RESUME_JOB = 'spaces.purge-resume'

/** Pages that are deleted for good together. Everybody who changes the tree waits for one portion at most. */
const PORTION = 200

const Params = z.object({ id: Id })

async function deletedSpaces(ctx: AppContext): Promise<DeletedSpace[]> {
  const { rows } = await sql<{
    id: string
    name: string
    icon: string | null
    deleted_at: Date
    deleted_by: string | null
    purging: boolean
    page_count: number
  }>`select s.id, s.name, s.icon, s.deleted_at, s.deleted_by, s.purging_since is not null as purging,
      (select count(*) from pages p where p.space_id = s.id and p.deleted_at is null)::int as page_count
    from spaces s where s.deleted_at is not null order by s.deleted_at desc, s.id`.execute(ctx.db)
  const authors = await ctx.users.authors(rows.map((row) => ({ userId: row.deleted_by, agent: false })))
  return rows.map((row, i) => ({
    id: row.id,
    name: row.name,
    icon: row.icon,
    deletedAt: row.deleted_at.toISOString(),
    deletedBy: authors[i]?.user ?? null,
    pageCount: row.page_count,
    purging: row.purging,
  }))
}

/** The deleted space, locked, so that it cannot be restored and deleted for good at the same time. */
async function lockDeleted(db: Db, id: string) {
  const space = await db
    .selectFrom('spaces')
    .select(['name', 'purging_since'])
    .where('id', '=', id)
    .where('deleted_at', 'is not', null)
    .forUpdate()
    .executeTakeFirst()
  if (!space) throw notFound('Space')
  return space
}

/** The name, or the name with the next free number if another space has got it since. */
async function freeName(db: Db, name: string): Promise<string> {
  const rows = await db.selectFrom('spaces').select('name').where('deleted_at', 'is', null).execute()
  const taken = new Set(rows.map((row) => row.name.toLowerCase()))
  // Cut between characters: half of an emoji is no valid text.
  const base = name.slice(0, 190).replace(/[\uD800-\uDBFF]$/, '')
  let free = name
  for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${base} (${n})`
  return free
}

/**
 * Brings a space back as it was: its pages, the trash, permissions, favorites and databases were never touched. Sites
 * that publish its pages start again, because publishing follows the same event.
 */
async function restoreSpace(tx: Tx, id: string): Promise<Space> {
  const { db, actor } = tx
  // Two spaces that come back at the same time must not get the same name.
  await lockTree(db)
  const before = await lockDeleted(db, id)
  if (before.purging_since) throw conflict('This space is being deleted for good. It cannot be restored any more.')
  const name = await freeName(db, before.name)
  const row = await db
    .updateTable('spaces')
    .set({ name, deleted_at: null, deleted_by: null })
    .where('id', '=', id)
    .returning(['id', 'name', 'icon', 'description', sql<string>`language::text`.as('language')])
    .executeTakeFirstOrThrow()
  await tx.audit(
    'space.restored',
    { kind: 'space', id },
    { name, ...(name === before.name ? {} : { oldName: before.name }) },
  )
  await tx.emit('space.changed', { spaceId: id })
  await tx.emit('access.changed', { targetIds: [id], userIds: null })
  return { ...row, role: await roleOnTarget(db, actor, id) }
}

/** Decides that a space is deleted for good. From here on there is no way back; a job does the work. */
async function startPurge(tx: Tx, ctx: AppContext, id: string, confirm: string): Promise<void> {
  const { db } = tx
  const space = await lockDeleted(db, id)
  if (confirm !== space.name) throw badRequest('Type the name of the space to confirm.')
  if (space.purging_since) return
  const site = await db
    .selectFrom('publish_sites')
    .innerJoin('pages', 'pages.id', 'publish_sites.root_page_id')
    .select('publish_sites.name')
    .where('pages.space_id', '=', id)
    .executeTakeFirst()
  if (site)
    throw conflict(
      `A page of this space is the start page of the published site "${site.name}". Remove the site first.`,
      { site: site.name },
    )
  const { pages } = await db
    .selectFrom('pages')
    .select((eb) => eb.fn.countAll<number>().as('pages'))
    .where('space_id', '=', id)
    .executeTakeFirstOrThrow()
  await db.updateTable('spaces').set({ purging_since: new Date() }).where('id', '=', id).execute()
  await tx.audit('space.purged', { kind: 'space', id }, { name: space.name, pages: Number(pages) })
  await ctx.jobs.enqueue(PURGE_JOB, { spaceId: id }, { tx, key: id })
}

/** All pages of the space, each one before the page above it. */
async function fromTheBottom(db: Db, spaceId: string): Promise<string[]> {
  const rows = await db.selectFrom('pages').select(['id', 'parent_id']).where('space_id', '=', spaceId).execute()
  const children = Map.groupBy(rows, (row) => row.parent_id)
  const ids = (children.get(null) ?? []).map((row) => row.id)
  for (const id of ids) for (const child of children.get(id) ?? []) ids.push(child.id)
  return ids.reverse()
}

/**
 * What is stored about the pages outside of them: deliveries of webhooks, which name their titles, their addresses on
 * published sites, and stored events. Events that a consumer has not read yet stay; they only hold ids, and go with the
 * daily clean-up.
 */
async function removeTraces(db: Db, spaceId: string): Promise<void> {
  const pages = sql`(select id from pages where space_id = ${spaceId}::uuid)`
  await sql`delete from webhook_deliveries d using pages p
    where p.space_id = ${spaceId}::uuid and d.body -> 'page' ->> 'id' = p.id::text`.execute(db)
  await sql`delete from publish_paths where page_id in ${pages}`.execute(db)
  await sql`delete from events e where (e.space_id = ${spaceId}::uuid or e.page_id in ${pages})
    and not exists (select 1 from event_cursors c where ${afterCursor})`.execute(db)
}

/** Tables with many rows for a single page. They are emptied before the lock of the tree is taken. */
const LARGE = ['page_versions', 'property_log', 'comment_threads', 'notifications'] as const

/**
 * Removes everything of a space that is being deleted for good, in portions: one transaction for 50,000 pages would
 * keep everybody else from changing the tree for a long time. Ends early when the server stops. What is left then is
 * found by `resumePurges`.
 */
export async function purgeSpace(ctx: AppContext, spaceId: string, signal: AbortSignal): Promise<void> {
  const stopped = () => signal.aborted || ctx.stopping.aborted
  const actor = systemActor()
  const wanted = async () =>
    ctx.db
      .selectFrom('spaces')
      .select('id')
      .where('id', '=', spaceId)
      .where('purging_since', 'is not', null)
      .executeTakeFirst()
  if (!(await wanted())) return
  await removeTraces(ctx.db, spaceId)
  for (;;) {
    for (const ids of chunks(await fromTheBottom(ctx.db, spaceId), PORTION)) {
      if (stopped()) return
      for (const table of LARGE)
        await sql`delete from ${sql.table(table)} where page_id = any(${ids as string[]}::uuid[])`.execute(ctx.db)
      await ctx.transaction(actor, async (tx) => {
        await lockTree(tx.db)
        await removePages(tx, ctx, ids)
      })
    }
    const done = await ctx.transaction(actor, async (tx) => {
      await lockTree(tx.db)
      // A change that was under way when the space was deleted can have brought one more page.
      const left = await tx.db.selectFrom('pages').select('id').where('space_id', '=', spaceId).executeTakeFirst()
      if (left) return false
      await tx.db.deleteFrom('grants').where('target_id', '=', spaceId).execute()
      await tx.db.deleteFrom('spaces').where('id', '=', spaceId).execute()
      ctx.files.adopt(tx)
      return true
    })
    if (done || stopped()) return
  }
}

/** Regularly: goes on with spaces whose job ended before its work, because the server stopped or something failed. */
export async function resumePurges(ctx: AppContext): Promise<void> {
  const spaces = await ctx.db.selectFrom('spaces').select('id').where('purging_since', 'is not', null).execute()
  for (const { id } of spaces) await ctx.jobs.enqueue(PURGE_JOB, { spaceId: id }, { key: id })
}

export const deletedSpaceRoutes: Routes = async (api, ctx) => {
  ctx.jobs.define<{ spaceId: string }>(PURGE_JOB, ({ spaceId }, signal) => purgeSpace(ctx, spaceId, signal), {
    timeoutSeconds: 6 * 3600,
  })
  ctx.jobs.define(RESUME_JOB, () => resumePurges(ctx), { schedule: '*/5 * * * *' })

  await api.register(async (scope) => {
    const admin = scope as unknown as Api
    admin.addHook('preHandler', async (request) => requireAdmin(request.actor))

    admin.get(
      '/admin/deleted-spaces',
      {
        schema: {
          summary: 'List deleted spaces',
          description:
            'Only for administrators. Deleted spaces, the last one first. Nobody sees their pages until the space is restored.',
          response: { 200: z.array(DeletedSpace) },
        },
      },
      () => deletedSpaces(ctx),
    )

    admin.post(
      '/admin/deleted-spaces/:id/restore',
      {
        schema: {
          summary: 'Restore a deleted space',
          description:
            'Only for administrators. Brings the space back with its pages, permissions, favorites and databases as they were. If another space has the same name now, the restored one gets a number, such as "Handbook (2)".',
          params: Params,
          response: { 200: Space },
        },
      },
      (request) => ctx.transaction(request.actor, (tx) => restoreSpace(tx, request.params.id)),
    )

    admin.delete(
      '/admin/deleted-spaces/:id',
      {
        schema: {
          summary: 'Delete a space for good',
          description:
            'Only for administrators. Removes a deleted space and all its pages with all versions, comments, files and log entries. `confirm` repeats the name of the space. The work goes on in the background; meanwhile the space is in the list with `purging`. This cannot be undone.',
          params: Params,
          querystring: DeleteSpaceQuery,
          response: { 200: Ok },
        },
      },
      async (request) => {
        await ctx.transaction(request.actor, (tx) => startPurge(tx, ctx, request.params.id, request.query.confirm))
        return { ok: true as const }
      },
    )
  })
}
