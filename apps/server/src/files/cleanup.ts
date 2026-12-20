import { DOC_FRAGMENT } from '@twigpage/schema/editor'
import { sql } from 'kysely'
import * as Y from 'yjs'
import type { AppContext } from '../core/context.ts'
import { chunks } from '../core/lists.ts'
import { idsIn } from './names.ts'
import { isId, markUsed, STORAGE_PREFIX } from './service.ts'

/**
 * Finds files that nothing uses any more and deletes them after FILE_RETENTION_DAYS.
 *
 * Deleting a file that is still in use loses data, so every step leans towards keeping:
 * - Any id of a file anywhere in a document, version, property value, icon, cover, publish setting, avatar or comment
 *   counts as a use, wherever it appears and on whichever page.
 * - Documents are read through `ctx.docs`, including changes not saved yet. If one document cannot be read, the run
 *   marks and deletes nothing at all, because the missing document might be the one that uses a file.
 * - New files get a day of grace: their block may not be saved yet.
 * - A mark is only a mark. It is cleared when the file is opened, when a page that uses it changes and by every later
 *   run that finds a use. Deletion locks the row and checks the mark again.
 *
 * A file belongs to one page, and who may see that page may open the file. When the page is deleted for good, the file
 * goes to another page that uses it, and from then on the rights of that page count.
 */

const BATCH = 100
const VERSION_BATCH = 20
const GRACE_HOURS = 24
/** Ids in text, for PostgreSQL. */
const ID_PATTERN = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'

export interface CleanupResult {
  complete: boolean
  marked: number
  cleared: number
  adopted: number
  deleted: number
}

/** Files that are in use. */
class Uses {
  readonly files = new Set<string>()
  /** The pages that use each file without a page. */
  readonly orphans: Map<string, Set<string>>

  constructor(orphans: readonly string[]) {
    this.orphans = new Map(orphans.map((id) => [id, new Set()]))
  }

  add(fileId: string, pageId: string | null): void {
    this.files.add(fileId)
    if (pageId) this.orphans.get(fileId)?.add(pageId)
  }
}

/** Files whose page was deleted for good. */
async function orphans(ctx: AppContext): Promise<string[]> {
  const rows = await ctx.db.selectFrom('files').select('id').where('page_id', 'is', null).execute()
  return rows.map((row) => row.id)
}

/** File ids among `candidates` that exist. Keeps the sets small: blocks and pages have ids of the same shape. */
async function existing(ctx: AppContext, candidates: readonly string[]): Promise<string[]> {
  if (candidates.length === 0) return []
  const rows = await sql<{
    id: string
  }>`select id from files where id = any(${candidates as string[]}::uuid[])`.execute(ctx.db)
  return rows.rows.map((row) => row.id)
}

/** Ids in all text of a stored Yjs document: the decoded tree and the raw strings, whichever finds more. */
export function idsInYdoc(update: Uint8Array): string[] {
  const doc = new Y.Doc()
  try {
    Y.applyUpdate(doc, update)
    const tree = doc.getXmlFragment(DOC_FRAGMENT).toString()
    return [...new Set([...idsIn(tree), ...idsIn(Buffer.from(update).toString('latin1'))])]
  } finally {
    doc.destroy()
  }
}

/** Uses outside of documents, found by the database itself. */
async function usedByRecords(ctx: AppContext, uses: Uses): Promise<void> {
  const { rows } = await sql<{ id: string; page: string | null }>`
    with texts as (
      select coalesce(icon, '') || ' ' || coalesce(cover, '') || ' ' || properties::text as t, id as page from pages
      union all select coalesce(icon, '') || ' ' || properties::text, page_id from page_versions
      union all select coalesce(icon, ''), null from spaces
      union all select config::text, null from publish_sites
      union all select coalesce(avatar_url, ''), null from users
      union all select coalesce(c.body, ''), t.page_id from comments c join comment_threads t on t.id = c.thread_id
      union all select config::text, database_id from views
      union all select config::text, database_id from properties
    ), found as (
      select distinct lower(m[1]) as id, page from texts, regexp_matches(t, ${ID_PATTERN}, 'g') as m
    )
    select files.id, found.page from files join found on files.id::text = found.id`.execute(ctx.db)
  for (const row of rows) uses.add(row.id, row.page)
}

/** Uses in the current documents of all pages, those in the trash included. Returns false if one could not be read. */
async function usedByDocuments(ctx: AppContext, uses: Uses): Promise<boolean> {
  let complete = true
  let after = '00000000-0000-0000-0000-000000000000'
  for (;;) {
    const pages = await ctx.db
      .selectFrom('pages')
      .select('id')
      .where('id', '>', after)
      .orderBy('id')
      .limit(BATCH)
      .execute()
    if (pages.length === 0) break
    after = pages.at(-1)!.id
    const found = new Map<string, string[]>()
    for (const page of pages) {
      try {
        found.set(page.id, idsIn(JSON.stringify(await ctx.docs.blocks(page.id))))
      } catch (error) {
        complete = false
        ctx.log.error({ err: error, pageId: page.id }, 'File clean-up could not read a document; nothing is marked')
      }
    }
    await addUses(ctx, uses, found)
  }
  return complete
}

/** Adds the ids that are files. `found` has the ids in the content of each page. */
async function addUses(ctx: AppContext, uses: Uses, found: ReadonlyMap<string, readonly string[]>): Promise<void> {
  const files = new Set(await existing(ctx, [...new Set([...found.values()].flat())]))
  for (const [pageId, ids] of found) for (const id of ids) if (files.has(id)) uses.add(id, pageId)
}

/** Uses in all versions. Read in small batches, because versions are full documents. */
async function usedByVersions(ctx: AppContext, uses: Uses): Promise<boolean> {
  let complete = true
  let after = '00000000-0000-0000-0000-000000000000'
  for (;;) {
    const versions = await ctx.db
      .selectFrom('page_versions')
      .select(['id', 'page_id', 'ydoc'])
      .where('id', '>', after)
      .orderBy('id')
      .limit(VERSION_BATCH)
      .execute()
    if (versions.length === 0) break
    after = versions.at(-1)!.id
    const found = new Map<string, string[]>()
    for (const version of versions) {
      try {
        found.set(version.page_id, [...(found.get(version.page_id) ?? []), ...idsInYdoc(version.ydoc)])
      } catch (error) {
        complete = false
        ctx.log.error(
          { err: error, versionId: version.id },
          'File clean-up could not read a version; nothing is marked',
        )
      }
    }
    await addUses(ctx, uses, found)
  }
  return complete
}

/**
 * Gives files without a page to one that uses them: rather one that people see than one in the trash, and the oldest of
 * several. A page in the trash is better than none, because it can be restored.
 */
async function giveToPages(ctx: AppContext, uses: Uses): Promise<number> {
  const pairs = [...uses.orphans].flatMap(([file, pages]) => [...pages].map((page) => ({ file, page })))
  if (pairs.length === 0) return 0
  const { numAffectedRows } = await sql`
    update files f set page_id = best.page, unused_since = null
    from (
      select distinct on (u.file) u.file, p.id as page
      from unnest(${pairs.map((pair) => pair.file)}::uuid[], ${pairs.map((pair) => pair.page)}::uuid[]) as u(file, page)
      join pages p on p.id = u.page join spaces s on s.id = p.space_id
      order by u.file, (p.deleted_at is not null or s.deleted_at is not null), p.id
    ) best
    where f.id = best.file and f.page_id is null`.execute(ctx.db)
  return Number(numAffectedRows ?? 0)
}

/**
 * Right after pages were deleted for good: their files that other pages still show go to one of these. Uses that nobody
 * sees at once, in old versions, are found by the daily clean-up.
 */
export async function adoptFiles(ctx: AppContext): Promise<number> {
  const uses = new Uses(await orphans(ctx))
  if (uses.orphans.size === 0) return 0
  await usedByRecords(ctx, uses)
  await usedByDocuments(ctx, uses)
  return giveToPages(ctx, uses)
}

export async function cleanUpFiles(ctx: AppContext, now = new Date()): Promise<CleanupResult> {
  const uses = new Uses(await orphans(ctx))
  await usedByRecords(ctx, uses)
  const documents = await usedByDocuments(ctx, uses)
  const versions = await usedByVersions(ctx, uses)
  const complete = documents && versions
  const used = uses.files
  const adopted = await giveToPages(ctx, uses)

  const marked = await ctx.db.selectFrom('files').select('id').where('unused_since', 'is not', null).execute()
  const toClear = marked.map((row) => row.id).filter((id) => used.has(id))
  await markUsed(ctx.db, toClear)
  if (!complete) return { complete, marked: 0, cleared: toClear.length, adopted, deleted: 0 }

  const graceEnd = new Date(now.getTime() - GRACE_HOURS * 3_600_000)
  const usedList = [...used]
  const newlyMarked = await sql<{ id: string }>`
    update files set unused_since = ${now}
    where unused_since is null and created_at < ${graceEnd} and not (id = any(${usedList}::uuid[]))
    returning id`.execute(ctx.db)

  const cutoff = new Date(now.getTime() - ctx.config.FILE_RETENTION_DAYS * 86_400_000)
  let deleted = 0
  for (;;) {
    const count = await ctx.db.transaction().execute(async (trx) => {
      // The lock makes a simultaneous open, which clears the mark, wait for this decision or win before it.
      const { rows } = await sql<{ id: string; storage_key: string }>`
        select id, storage_key from files
        where unused_since < ${cutoff} and not (id = any(${usedList}::uuid[]))
        order by id limit 500 for update skip locked`.execute(trx)
      if (rows.length === 0) return 0
      await trx
        .deleteFrom('files')
        .where(
          'id',
          'in',
          rows.map((row) => row.id),
        )
        .execute()
      // Storage last: if it fails, the transaction rolls back and the rows stay for the next run.
      await ctx.storage.delete(rows.map((row) => row.storage_key))
      return rows.length
    })
    deleted += count
    if (count === 0) break
  }
  return { complete, marked: newlyMarked.rows.length, cleared: toClear.length, adopted, deleted }
}

/** Those of the objects that no file knows about. */
async function withoutFile(ctx: AppContext, keys: readonly string[]): Promise<string[]> {
  const { rows } = await sql<{ storage_key: string }>`
    select storage_key from files where storage_key = any(${keys as string[]}::text[])`.execute(ctx.db)
  const known = new Set(rows.map((row) => row.storage_key))
  return keys.filter((key) => !known.has(key))
}

/**
 * Removes objects in the storage that no file knows about: the process ended between storing an object and writing its
 * row, or an older database was restored. Nothing else would ever find them.
 *
 * An upload, an import or a copy writes the row within minutes after the object. An object must be older than
 * FILE_RETENTION_DAYS (at least one day) all the same: until then the database that knows it may come back from a backup.
 * If more objects look lost than not, the storage and the database hardly belong together, and nothing is removed.
 */
export async function removeStrayObjects(ctx: AppContext, now = new Date()): Promise<number> {
  const limit = now.getTime() - ctx.config.FILE_RETENTION_DAYS * 86_400_000
  const stray: string[] = []
  let seen = 0
  for await (const objects of ctx.storage.list(STORAGE_PREFIX)) {
    const old = objects
      .filter(({ key, modified }) => modified.getTime() < limit && isId(key.slice(STORAGE_PREFIX.length)))
      .map(({ key }) => key)
    seen += old.length
    stray.push(...(await withoutFile(ctx, old)))
  }
  if (stray.length * 2 > seen) {
    ctx.log.warn({ stray: stray.length, seen }, 'Most objects in the storage belong to no file; nothing is removed')
    return 0
  }
  let removed = 0
  for (const part of chunks(stray)) {
    const keys = await withoutFile(ctx, part)
    await ctx.storage.delete(keys)
    removed += keys.length
  }
  return removed
}

const anyMarked = async (ctx: AppContext): Promise<boolean> =>
  (await ctx.db.selectFrom('files').select('id').where('unused_since', 'is not', null).limit(1).execute()).length > 0

/** Like `clearMarksForPage` for pages of which only the properties changed, which needs no look into the documents. */
export async function clearMarksForProperties(ctx: AppContext, pageIds: readonly string[]): Promise<void> {
  if (!(await anyMarked(ctx))) return
  const { rows } = await sql<{ id: string }>`
    select distinct lower(m[1]) as id from pages, regexp_matches(properties::text, ${ID_PATTERN}, 'g') as m
    where pages.id = any(${pageIds as string[]}::uuid[])`.execute(ctx.db)
  await markUsed(
    ctx.db,
    await existing(
      ctx,
      rows.map((row) => row.id),
    ),
  )
}

/** Clears marks of files that a page uses now. Called after changes, so that a wrong mark does not last a day. */
export async function clearMarksForPage(ctx: AppContext, pageId: string): Promise<void> {
  if (!(await anyMarked(ctx))) return
  const page = await ctx.db
    .selectFrom('pages')
    .select(['icon', 'cover', 'properties'])
    .where('id', '=', pageId)
    .executeTakeFirst()
  if (!page) return
  const text = `${page.icon ?? ''} ${page.cover ?? ''} ${JSON.stringify(page.properties)} ${JSON.stringify(
    await ctx.docs.blocks(pageId),
  )}`
  await markUsed(ctx.db, await existing(ctx, idsIn(text)))
}
