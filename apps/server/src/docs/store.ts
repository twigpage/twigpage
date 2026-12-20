import { SCHEMA_VERSION } from '@twigpage/schema/editor'
import { sql } from 'kysely'
import { type Actor, systemActor } from '../core/actor.ts'
import { chunks } from '../core/lists.ts'
import type { PreparedDoc } from '../core/services.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import { DERIVE_VERSION, type Derived } from './tasks.ts'
import type { PageLink } from './ydoc.ts'

/** Stored documents in `page_docs`. Nothing outside this module reads or writes that table. */

export const toBuffer = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

export interface StoredDoc {
  state: Uint8Array
  revision: number
  /** Block schema of the server that wrote it. */
  schemaVersion: number
}

export async function loadStored(db: Db, pageId: string): Promise<StoredDoc | null> {
  const row = await db
    .selectFrom('page_docs')
    .select(['ydoc', 'revision', 'schema_version'])
    .where('page_id', '=', pageId)
    .executeTakeFirst()
  return row ? { state: new Uint8Array(row.ydoc), revision: row.revision, schemaVersion: row.schema_version } : null
}

export async function storedRevision(db: Db, pageId: string): Promise<number | null> {
  const row = await db.selectFrom('page_docs').select('revision').where('page_id', '=', pageId).executeTakeFirst()
  return row?.revision ?? null
}

/** Search text, search vector (in the language of the space) and links, or only a mark that they must be derived again. */
export async function writeDerived(db: Db, pageId: string, derived: Derived | null): Promise<void> {
  if (!derived) {
    await db.updateTable('page_docs').set({ derive_version: 0 }).where('page_id', '=', pageId).execute()
    return
  }
  await sql`
    update page_docs set search_text = ${derived.text},
      search_vector = page_search_vector((select s.language from pages p join spaces s on s.id = p.space_id where p.id = ${pageId}::uuid), ${derived.text}),
      derive_version = ${DERIVE_VERSION}
    where page_id = ${pageId}::uuid`.execute(db)
  await db.deleteFrom('page_links').where('from_page', '=', pageId).execute()
  await insertLinks(
    db,
    derived.links.map((link) => ({ pageId, link })),
  )
}

async function insertLinks(db: Db, links: readonly { pageId: string; link: PageLink }[]): Promise<void> {
  for (const part of chunks(links, 1000))
    await db
      .insertInto('page_links')
      .values(
        part.map(({ pageId, link }) => ({
          from_page: pageId,
          to_page: link.toPage,
          from_block: link.fromBlock,
          to_block: link.toBlock,
          kind: link.kind,
        })),
      )
      .execute()
}

interface NewDoc {
  pageId: string
  doc: PreparedDoc
}

/** Bytes in one statement. A single document may be larger. */
const STATEMENT_BYTES = 8 * 1024 * 1024

/** Documents that go into one statement together: many small ones, or few large ones. */
function* portions(docs: readonly NewDoc[]): Generator<NewDoc[]> {
  for (const part of chunks(docs)) {
    let portion: NewDoc[] = []
    let bytes = 0
    for (const one of part) {
      const size = one.doc.state.byteLength + (one.doc.derived?.text.length ?? 0)
      if (portion.length > 0 && bytes + size > STATEMENT_BYTES) {
        yield portion
        portion = []
        bytes = 0
      }
      portion.push(one)
      bytes += size
    }
    yield portion
  }
}

/** Stores the documents of new pages, whose rows exist already, with everything derived from them. */
export async function insertDocs(tx: Tx, docs: readonly NewDoc[]): Promise<void> {
  for (const part of portions(docs)) {
    const values = part.map(
      ({ pageId, doc }) => sql`(${pageId}::uuid, ${toBuffer(doc.state)}::bytea, ${doc.derived?.text ?? null}::text)`,
    )
    await sql`
      insert into page_docs (page_id, ydoc, revision, schema_version, search_text, search_vector, derive_version)
      select d.page_id, d.ydoc, 1, ${SCHEMA_VERSION}::int, coalesce(d.body, ''),
        case when d.body is null then ''::tsvector else page_search_vector(s.language, d.body) end,
        case when d.body is null then 0 else ${DERIVE_VERSION}::int end
      from (values ${sql.join(values)}) as d(page_id, ydoc, body)
      join pages p on p.id = d.page_id join spaces s on s.id = p.space_id`.execute(tx.db)
    await insertLinks(
      tx.db,
      part.flatMap(({ pageId, doc }) => (doc.derived?.links ?? []).map((link) => ({ pageId, link }))),
    )
  }
}

export interface Author {
  userId: string | null
  agent: boolean
}

export interface SaveInput {
  pageId: string
  state: Uint8Array
  /** The revision the live document is based on. */
  revision: number
  derived: Derived | null
  /** People who changed the document since the last save, the most recent last. */
  authors: readonly Author[]
}

export type SaveOutcome =
  | { kind: 'saved'; revision: number }
  /** Somebody else (another process) saved in between: merge `state` and try again. */
  | ({ kind: 'conflict' } & StoredDoc)
  /** The page has been deleted for good. */
  | { kind: 'gone' }

/** The actor recorded with the save's event: the last person who changed something, if any. */
export function saveActor(authors: readonly Author[]): Actor {
  const last = authors.at(-1)
  return { ...systemActor('Editor', last?.userId ?? null), agent: last?.agent ?? false }
}

/**
 * One transaction: lock the page, check the revision, write document and derived data, record who changed it and
 * announce the change.
 */
export async function saveInTx(tx: Tx, input: SaveInput): Promise<SaveOutcome> {
  const page = await tx.db
    .selectFrom('pages')
    .select(['id', 'space_id'])
    .where('id', '=', input.pageId)
    .forUpdate()
    .executeTakeFirst()
  if (!page) return { kind: 'gone' }
  const row = await tx.db
    .selectFrom('page_docs')
    .select('revision')
    .where('page_id', '=', input.pageId)
    .forUpdate()
    .executeTakeFirst()
  if (!row) return { kind: 'gone' }
  if (row.revision !== input.revision) {
    return { kind: 'conflict', ...(await loadStored(tx.db, input.pageId))! }
  }
  const revision = row.revision + 1
  await tx.db
    .updateTable('page_docs')
    .set({ ydoc: toBuffer(input.state), revision, schema_version: SCHEMA_VERSION, updated_at: new Date() })
    .where('page_id', '=', input.pageId)
    .execute()
  await writeDerived(tx.db, input.pageId, input.derived)

  const last = input.authors.at(-1)
  if (last)
    await tx.db
      .updateTable('pages')
      .set({ updated_at: new Date(), updated_by: last.userId, updated_by_agent: last.agent })
      .where('id', '=', input.pageId)
      .execute()
  const people = input.authors.filter((author): author is { userId: string; agent: boolean } => author.userId !== null)
  if (people.length > 0)
    await tx.db
      .insertInto('page_pending_authors')
      .values(people.map((author) => ({ page_id: input.pageId, user_id: author.userId, agent: author.agent })))
      .onConflict((oc) => oc.columns(['page_id', 'user_id', 'agent']).doUpdateSet({ last_at: new Date() }))
      .execute()
  await tx.emit('page.content_changed', { pageId: input.pageId, spaceId: page.space_id, revision })
  return { kind: 'saved', revision }
}
