import type { PageVersion, VersionKind } from '@twigpage/schema/api'
import { SCHEMA_VERSION } from '@twigpage/schema/editor'
import { sql } from 'kysely'
import { type Actor, systemActor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { badRequest, notFound } from '../core/errors.ts'
import { newId } from '../core/ids.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import { requirePage } from '../permissions/index.ts'
import { toBuffer } from './store.ts'

/** Full snapshots of a page: document, title, icon and properties, with everybody who changed it since the last one. */

export interface VersionRow {
  id: string
  page_id: string
  created_at: Date
  kind: VersionKind
  name: string | null
  title: string
  icon: string | null
  authors: { userId: string; agent: boolean }[]
  size: number
}

/** Content of a page. `revision`: the stored revision whose content it has for certain. It may have more. */
export interface Snapshot {
  state: Uint8Array
  revision: number
}

/**
 * When a later revision than the one in the snapshot is stored, the page counts as changed since this version, and its
 * authors stay noted for the next one.
 */
export async function insertVersion(
  tx: Tx,
  pageId: string,
  { state, revision }: Snapshot,
  kind: VersionKind,
  name: string | null,
): Promise<string> {
  // Same lock order as a save (page row first), so that both can run at the same time without a deadlock.
  await tx.db.selectFrom('pages').select('id').where('id', '=', pageId).forUpdate().executeTakeFirst()
  const page = await tx.db
    .selectFrom('pages')
    .innerJoin('page_docs', 'page_docs.page_id', 'pages.id')
    .select(['pages.title', 'pages.icon', 'pages.properties', 'page_docs.revision'])
    .where('pages.id', '=', pageId)
    .executeTakeFirst()
  if (!page) throw notFound()
  const author = ['user_id', 'agent', 'first_at'] as const
  const authors =
    revision === page.revision
      ? await tx.db.deleteFrom('page_pending_authors').where('page_id', '=', pageId).returning(author).execute()
      : await tx.db.selectFrom('page_pending_authors').where('page_id', '=', pageId).select(author).execute()
  authors.sort((a, b) => a.first_at.getTime() - b.first_at.getTime())
  const id = newId()
  await tx.db
    .insertInto('page_versions')
    .values({
      id,
      page_id: pageId,
      kind,
      name,
      title: page.title,
      icon: page.icon,
      properties: JSON.stringify(page.properties),
      ydoc: toBuffer(state),
      schema_version: SCHEMA_VERSION,
      revision,
      authors: JSON.stringify(authors.map((a) => ({ userId: a.user_id, agent: a.agent }))),
      created_by: tx.actor.userId,
    })
    .execute()
  await tx.emit('versions.changed', { pageId })
  return id
}

/** True if the page changed since its latest version (or has none yet). */
export async function changedSinceVersion(db: Db, pageId: string): Promise<boolean> {
  const row = await sql<{ changed: boolean }>`
    select coalesce((select v.revision from page_versions v where v.page_id = d.page_id
      order by v.created_at desc, v.id desc limit 1) <> d.revision, true) as changed
    from page_docs d where d.page_id = ${pageId}::uuid`.execute(db)
  return row.rows[0]?.changed ?? false
}

/**
 * Removes the notes on who changed a page whose latest version has all of it. Returns false if it changed since. Locks
 * the page, so that nobody can save in between.
 */
export async function clearAuthors(tx: Tx, pageId: string): Promise<boolean> {
  await tx.db.selectFrom('pages').select('id').where('id', '=', pageId).forUpdate().executeTakeFirst()
  if (await changedSinceVersion(tx.db, pageId)) return false
  await tx.db.deleteFrom('page_pending_authors').where('page_id', '=', pageId).execute()
  return true
}

/**
 * People (not agents) changed the page since its latest version. What a person created a page with, for example by a
 * copy or an import, counts until there is a version.
 */
export async function changedByPeople(db: Db, pageId: string): Promise<boolean> {
  const row = await sql<{ changed: boolean }>`
    select exists (select 1 from page_pending_authors a where a.page_id = p.id and not a.agent)
      or (not p.created_by_agent and not exists (select 1 from page_versions v where v.page_id = p.id)) as changed
    from pages p where p.id = ${pageId}::uuid`.execute(db)
  return row.rows[0]?.changed ?? false
}

export async function latestVersion(db: Db, pageId: string): Promise<Uint8Array | null> {
  const row = await db
    .selectFrom('page_versions')
    .select('ydoc')
    .where('page_id', '=', pageId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()
  return row ? new Uint8Array(row.ydoc) : null
}

/** A version the actor may see, with the role on its page. */
export async function requireVersion(db: Db, actor: Actor, versionId: string, role: 'view' | 'edit') {
  const version = await db
    .selectFrom('page_versions')
    .select(['id', 'page_id', 'kind', 'name', 'title', 'icon', 'ydoc', 'created_at'])
    .where('id', '=', versionId)
    .executeTakeFirst()
  if (!version) throw notFound('Version')
  try {
    await requirePage(db, actor, version.page_id, role)
  } catch (error) {
    if ((error as { code?: string }).code === 'not_found') throw notFound('Version')
    throw error
  }
  return version
}

const encodeCursor = (row: { created_at: Date; id: string }) =>
  Buffer.from(`${row.created_at.toISOString()}|${row.id}`).toString('base64url')
function decodeCursor(cursor: string): { at: Date; id: string } {
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|')
  const date = new Date(at ?? '')
  if (!id || Number.isNaN(date.getTime())) throw badRequest('Invalid cursor.')
  return { at: date, id }
}

export async function listVersions(
  ctx: AppContext,
  pageId: string,
  cursor: string | null,
  limit: number,
): Promise<{ items: PageVersion[]; nextCursor: string | null }> {
  let query = ctx.db
    .selectFrom('page_versions')
    .select([
      'id',
      'page_id',
      'created_at',
      'kind',
      'name',
      'title',
      'icon',
      'authors',
      sql<number>`octet_length(ydoc)`.as('size'),
    ])
    .where('page_id', '=', pageId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(limit + 1)
  if (cursor) {
    const { at, id } = decodeCursor(cursor)
    query = query.where(sql<boolean>`(created_at, id) < (${at}, ${id}::uuid)`)
  }
  const rows = (await query.execute()) as VersionRow[]
  const page = rows.slice(0, limit)
  return {
    items: await Promise.all(page.map((row) => toVersion(ctx, row))),
    nextCursor: rows.length > limit ? encodeCursor(page.at(-1)!) : null,
  }
}

export async function toVersion(ctx: AppContext, row: VersionRow): Promise<PageVersion> {
  return {
    id: row.id,
    pageId: row.page_id,
    createdAt: row.created_at.toISOString(),
    kind: row.kind,
    name: row.name,
    title: row.title,
    icon: row.icon,
    authors: await ctx.users.authors(row.authors.map((a) => ({ userId: a.userId, agent: a.agent }))),
    sizeBytes: row.size,
  }
}

export async function versionRow(db: Db, versionId: string): Promise<VersionRow> {
  return (await db
    .selectFrom('page_versions')
    .select([
      'id',
      'page_id',
      'created_at',
      'kind',
      'name',
      'title',
      'icon',
      'authors',
      sql<number>`octet_length(ydoc)`.as('size'),
    ])
    .where('id', '=', versionId)
    .executeTakeFirstOrThrow()) as VersionRow
}

/** Pages whose editing paused long enough, or that have been edited for a long time without a version. */
export async function pagesDueForVersion(db: Db, idleMinutes: number, intervalMinutes: number): Promise<string[]> {
  const { rows } = await sql<{ page_id: string }>`
    select page_id from page_pending_authors group by page_id
    having max(last_at) < now() - make_interval(secs => ${idleMinutes * 60})
      or min(first_at) < now() - make_interval(secs => ${intervalMinutes * 60})
    limit 200`.execute(db)
  return rows.map((row) => row.page_id)
}

export const versionActor = () => systemActor('Versions')
