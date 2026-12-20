import type { Database, DatabaseSummary, QueryResult } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { describePermissionCases, PAGES, type PermissionAdapter, type World } from './cases.ts'
import { allowed, perSubject, sharedWorld } from './shared.ts'

/**
 * Rows, totals and groups of a database. One database in space B holds a row for every page of the world, with the
 * same effective grants as that page: a row of a page that inherits from space B inherits too; any other row gets its
 * own grants, copied from where the page gets its access (a restricted page, or another space). Rows of pages in the
 * trash are in the trash. So every row must show to exactly those who may see its page.
 */
let databaseId = ''
let doneId = ''
let viewId = ''
const rowOf = new Map<string, string>()
const pageOf = new Map<string, string>()
const doneOf = new Map<string, boolean>()

async function prepare(world: World): Promise<void> {
  const owner = world.subjects.owner.user
  const { db } = world.app.ctx
  const database = await owner.ok<Database>('POST', '/databases', {
    spaceId: world.spaces.b,
    parentId: null,
    title: 'Mirror',
    properties: [{ name: 'Done', type: 'checkbox', config: {} }],
  })
  databaseId = database.id
  doneId = database.properties.find((p) => p.name === 'Done')!.id
  for (const [i, key] of PAGES.entries()) {
    const done = i % 2 === 0
    const row = await owner.ok<{ id: string }>('POST', '/pages', {
      spaceId: world.spaces.b,
      parentId: databaseId,
      title: `Row ${key}`,
      properties: { set: { [doneId]: done } },
    })
    rowOf.set(world.pages[key], row.id)
    pageOf.set(row.id, world.pages[key])
    doneOf.set(row.id, done)
    const page = await db
      .selectFrom('pages')
      .select(['access_root', 'deleted_at'])
      .where('id', '=', world.pages[key])
      .executeTakeFirstOrThrow()
    if (page.deleted_at) await owner.ok('DELETE', `/pages/${row.id}`)
    if (page.access_root === world.spaces.b) continue
    // Grants of a deleted space count for nothing, so a page there gives its row no grants at all.
    const source =
      page.access_root === world.spaces.d
        ? []
        : await db
            .selectFrom('grants')
            .select(['subject_kind', 'subject_id', 'role'])
            .where('target_id', '=', page.access_root)
            .execute()
    await db.updateTable('pages').set({ restricted: true, access_root: row.id }).where('id', '=', row.id).execute()
    if (source.length > 0)
      await db
        .insertInto('grants')
        .values(source.map((grant) => ({ ...grant, target_id: row.id })))
        .execute()
  }
  const view = await db.selectFrom('views').select('id').where('database_id', '=', databaseId).executeTakeFirstOrThrow()
  viewId = view.id
  await sql`update views set config = config || jsonb_build_object('groupBy', ${doneId}::text)
    where id = ${viewId}::uuid`.execute(db)
}

const setup = sharedWorld({}, prepare)

/** Visible rows by query, checked against the totals and groups of the summary. */
const visibleRows = perSubject(async (subject) => {
  const reply = await subject.request<QueryResult>('POST', `/databases/${databaseId}/query`, { limit: 500 })
  if (!allowed(reply.status)) return []
  const rows = reply.body.rows
  if (reply.body.total !== rows.length) throw new Error(`Total ${reply.body.total} for ${rows.length} rows`)
  const summary = await subject.request<DatabaseSummary>('POST', `/databases/${databaseId}/summary`, { viewId })
  if (!allowed(summary.status)) throw new Error('The summary is refused while the query is allowed')
  if (summary.body.total !== rows.length) throw new Error(`Summary total ${summary.body.total} for ${rows.length}`)
  for (const group of summary.body.groups) {
    const expected = rows.filter((row) => String(row.properties[doneId] === true) === String(group.key)).length
    if (group.count !== expected) throw new Error(`Group ${group.key} counts ${group.count}, expected ${expected}`)
  }
  return rows.map((row) => pageOf.get(row.id) ?? row.id)
})

const rows: PermissionAdapter = {
  canRead: async (subject, pageId, world) => (await visibleRows(subject, world)).includes(pageId),
  async canEdit(subject, pageId) {
    const row = rowOf.get(pageId)!
    // Sets the value the row has already, so that the groups stay as they are.
    const reply = await subject.request('PATCH', `/pages/${row}/properties`, { set: { [doneId]: doneOf.get(row) } })
    return allowed(reply.status)
  },
  listVisible: visibleRows,
}
describePermissionCases('database rows, totals and groups', rows, setup)
