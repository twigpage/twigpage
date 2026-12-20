import type {
  ChangeProperties,
  Database,
  DatabaseSummary,
  Property,
  QueryDatabase,
  QueryResult,
  RowResult,
} from '@twigpage/schema/api'
import { sql } from 'kysely'
import type { AppContext } from '../../src/core/context.ts'
import type { Tx } from '../../src/core/transaction.ts'
import { createTestApp, type TestApp, type TestOptions, type TestUser } from '../harness.ts'

/**
 * The document service is built by another module. These tests only need pages to have a stored document, so a small
 * stand-in writes an empty one.
 */
export function fakeDocs(): Partial<AppContext['docs']> {
  const store = async (tx: Tx, pageId: string) => {
    await sql`insert into page_docs (page_id, ydoc, schema_version) values (${pageId}::uuid, ''::bytea, 1)
      on conflict (page_id) do nothing`.execute(tx.db)
  }
  return {
    create: (tx, pageId) => store(tx, pageId),
    prepare: async (contents) => contents.map(() => ({ state: new Uint8Array(), derived: null })),
    createPrepared: async (tx, docs) => {
      for (const { pageId } of docs) await store(tx, pageId)
    },
    blocks: async () => [],
    disconnect: async () => {},
    flush: async () => {},
  }
}

export interface DbTest {
  app: TestApp
  owner: TestUser
  spaceId: string
  /** Creates a database as `owner` (or `as`). */
  database(
    title: string,
    properties?: unknown[],
    options?: { as?: TestUser; parentId?: string | null },
  ): Promise<Database>
  property(databaseId: string, property: unknown, as?: TestUser): Promise<Property>
  /** Creates a row through `POST /pages`. */
  row(databaseId: string, title: string, set?: Record<string, unknown>, as?: TestUser): Promise<string>
  change(pageId: string, change: ChangeProperties, as?: TestUser): Promise<RowResult>
  query(databaseId: string, query?: QueryDatabase, as?: TestUser): Promise<QueryResult>
  summary(databaseId: string, query?: QueryDatabase, as?: TestUser): Promise<DatabaseSummary>
  /** All rows, following cursors. */
  all(databaseId: string, query?: QueryDatabase, as?: TestUser): Promise<QueryResult['rows']>
  close(): Promise<void>
}

export async function dbTest(options: TestOptions = {}): Promise<DbTest> {
  const app = await createTestApp({
    ...options,
    services: { docs: fakeDocs() as AppContext['docs'], ...options.services },
  })
  const owner = await app.user('Owner')
  const spaceId = await app.space({ [owner.id]: 'full' })
  const test: DbTest = {
    app,
    owner,
    spaceId,
    database: (title, properties = [], { as = owner, parentId = null } = {}) =>
      as.ok<Database>('POST', '/databases', { spaceId, parentId, title, properties }),
    property: (databaseId, property, as = owner) =>
      as.ok<Property>('POST', `/databases/${databaseId}/properties`, property),
    async row(databaseId, title, set = {}, as = owner) {
      const page = await as.ok<{ id: string }>('POST', '/pages', {
        spaceId,
        parentId: databaseId,
        title,
        properties: { set },
      })
      return page.id
    },
    change: (pageId, change, as = owner) => as.ok<RowResult>('PATCH', `/pages/${pageId}/properties`, change),
    query: (databaseId, query = {}, as = owner) => as.ok<QueryResult>('POST', `/databases/${databaseId}/query`, query),
    summary: (databaseId, query = {}, as = owner) =>
      as.ok<DatabaseSummary>('POST', `/databases/${databaseId}/summary`, query),
    async all(databaseId, query = {}, as = owner) {
      const rows: QueryResult['rows'] = []
      let cursor: string | null = null
      do {
        const result: QueryResult = await test.query(databaseId, { ...query, cursor }, as)
        rows.push(...result.rows)
        cursor = result.nextCursor
      } while (cursor)
      return rows
    },
    close: () => app.close(),
  }
  return test
}

export const option = (name: string, id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  color: 'default',
  ...extra,
})
