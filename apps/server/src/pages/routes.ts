import {
  Backlink,
  CreatePage,
  DuplicatePage,
  Id,
  MovePage,
  Ok,
  Page,
  RepeatHeaders,
  TrashItem,
  TrashQuery,
  UpdatePage,
} from '@twigpage/schema/api'
import { sql } from 'kysely'
import { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { afterTimeCursor, encodeTimeCursor, microseconds } from '../core/cursor.ts'
import { notFound } from '../core/errors.ts'
import { isRepeated } from '../core/repeated.ts'
import type { Routes } from '../core/routes.ts'
import { pageAccess, requirePage, visible } from '../permissions/index.ts'
import { createPageNow, duplicatePage, movePage, purgePage, restorePage, trashPage, updatePage } from './service.ts'
import { pageView } from './view.ts'

const Params = z.object({ id: Id })

/** Reads the page after a change, outside the transaction, with the actor's current role. */
async function viewAfter(ctx: AppContext, actor: Actor, pageId: string): Promise<Page> {
  const access = await pageAccess(ctx.db, actor, pageId, { allowDeleted: true })
  if (!access) throw notFound()
  return pageView(ctx, ctx.db, actor, access)
}

export const pageRoutes: Routes = (api, ctx) => {
  api.post('/pages', { schema: { body: CreatePage, response: { 200: Page } } }, async (request) => {
    const page = await createPageNow(ctx, request.actor, request.body)
    return viewAfter(ctx, request.actor, page.id)
  })

  api.get('/pages/:id', { schema: { params: Params, response: { 200: Page } } }, async (request) => {
    // Pages in the trash can be opened, so that the app can show them with a note and a restore button.
    const access = await requirePage(ctx.db, request.actor, request.params.id, 'view', { allowDeleted: true })
    return pageView(ctx, ctx.db, request.actor, access)
  })

  api.patch(
    '/pages/:id',
    { schema: { params: Params, headers: RepeatHeaders, body: UpdatePage, response: { 200: Page } } },
    async (request) => {
      await ctx.transaction(request.actor, async (tx) => {
        if (!(await isRepeated(tx, request.headers))) await updatePage(tx, request.params.id, request.body)
      })
      return viewAfter(ctx, request.actor, request.params.id)
    },
  )

  api.post(
    '/pages/:id/move',
    { schema: { params: Params, body: MovePage, response: { 200: Page } } },
    async (request) => {
      await ctx.transaction(request.actor, (tx) => movePage(tx, ctx, request.params.id, request.body))
      return viewAfter(ctx, request.actor, request.params.id)
    },
  )

  api.post(
    '/pages/:id/duplicate',
    { schema: { params: Params, body: DuplicatePage.default({ withChildren: false }), response: { 200: Page } } },
    async (request) => {
      const copy = await duplicatePage(ctx, request.actor, request.params.id, request.body.withChildren)
      return viewAfter(ctx, request.actor, copy.id)
    },
  )

  api.delete('/pages/:id', { schema: { params: Params, response: { 200: Ok } } }, async (request) => {
    await ctx.transaction(request.actor, (tx) => trashPage(tx, ctx, request.params.id))
    return { ok: true as const }
  })

  api.post('/pages/:id/restore', { schema: { params: Params, response: { 200: Page } } }, async (request) => {
    await ctx.transaction(request.actor, (tx) => restorePage(tx, request.params.id))
    return viewAfter(ctx, request.actor, request.params.id)
  })

  api.delete(
    '/pages/:id/permanently',
    {
      schema: {
        summary: 'Delete a page for good',
        description:
          'Only for administrators. Removes a page that is in the trash, and everything below it, with all versions, comments, files and log entries. This cannot be undone.',
        params: Params,
        response: { 200: Ok },
      },
    },
    async (request) => {
      await ctx.transaction(request.actor, (tx) => purgePage(tx, ctx, request.params.id))
      return { ok: true as const }
    },
  )

  api.get('/trash', { schema: { querystring: TrashQuery, response: { 200: z.array(TrashItem) } } }, async (request) => {
    const { actor } = request
    const { spaceId, q, cursor, limit } = request.query
    const filters = [
      ...(spaceId ? [sql`and p.space_id = ${spaceId}::uuid`] : []),
      ...(q ? [sql`and p.title ilike ${`%${q.replaceAll(/[\\%_]/g, (sign) => `\\${sign}`)}%`}`] : []),
      ...(cursor ? [sql`and ${afterTimeCursor(cursor, 'p.deleted_at', 'p.id')}`] : []),
    ]
    // Only the pages somebody deleted, not those that went with them; the count includes only visible ones. The index on
    // `deleted_root` serves only queries that say `deleted_at is not null`.
    const { rows } = await sql<{
      id: string
      title: string
      icon: string | null
      kind: 'page' | 'database'
      space_id: string
      deleted_at: Date
      deleted_by: string | null
      page_count: number
      micros: string
    }>`select p.id, p.title, p.icon, p.kind, p.space_id, p.deleted_at, p.deleted_by,
          (select count(*) from pages c where c.deleted_root = p.id and c.deleted_at is not null
            and ${visible(actor, 'view', 'c.access_root')})::int as page_count,
          ${microseconds('p.deleted_at')} as micros
        from pages p
        where p.deleted_at is not null and p.deleted_root = p.id ${sql.join(filters, sql` `)}
          and ${visible(actor, 'view', 'p.access_root')}
          and exists (select 1 from spaces s where s.id = p.space_id and s.deleted_at is null)
        order by p.deleted_at desc, p.id desc
        limit ${limit}`.execute(ctx.db)
    const users = await ctx.users.authors(rows.map((row) => ({ userId: row.deleted_by, agent: false })))
    return rows.map((row, i) => ({
      id: row.id,
      title: row.title,
      icon: row.icon,
      kind: row.kind,
      spaceId: row.space_id,
      deletedAt: row.deleted_at.toISOString(),
      deletedBy: users[i]?.user ?? null,
      pageCount: row.page_count,
      cursor: encodeTimeCursor(row.micros, row.id),
    }))
  })

  api.get(
    '/pages/:id/backlinks',
    { schema: { params: Params, response: { 200: z.array(Backlink) } } },
    async (request) => {
      const { actor } = request
      await requirePage(ctx.db, actor, request.params.id, 'view')
      const { rows } = await sql<{
        id: string
        title: string
        icon: string | null
        from_block: string
        kind: 'link' | 'mention' | 'embed'
      }>`select distinct p.id, p.title, p.icon, l.from_block, l.kind from page_links l
          join pages p on p.id = l.from_page
        where l.to_page = ${request.params.id}::uuid and p.deleted_at is null and p.id <> l.to_page
          and ${visible(actor, 'view', 'p.access_root')}
        order by p.title, p.id, l.from_block
        limit 1000`.execute(ctx.db)
      return rows.map((row) => ({
        page: { id: row.id, title: row.title, icon: row.icon },
        blockId: row.from_block,
        kind: row.kind,
      }))
    },
  )

  api.get(
    '/pages/by-source/:id',
    { schema: { params: z.object({ id: z.string().min(1).max(500) }), response: { 200: Page } } },
    // For links from before an import. They carry the id, with or without dashes, but not the name of the system.
    async (request) => {
      const { id } = request.params
      const hex = /^[0-9a-f]{32}$/.exec(id.replaceAll('-', '').toLowerCase())?.[0]
      const ids = hex ? [id, hex, hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')] : [id]
      const rows = await ctx.db
        .selectFrom('pages')
        .select('id')
        .where('source_id', 'in', ids)
        .union(
          ctx.db
            .selectFrom('import_items')
            .select('page_id as id')
            .where('kind', '=', 'alias')
            .where('source_id', 'in', ids),
        )
        .limit(20)
        .execute()
      for (const row of rows) {
        const access = await pageAccess(ctx.db, request.actor, row.id)
        if (access) return pageView(ctx, ctx.db, request.actor, access)
      }
      throw notFound()
    },
  )
}
