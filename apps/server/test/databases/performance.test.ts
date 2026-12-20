import type { Database, QueryDatabase } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hitsQuery, prepare } from '../../src/databases/query.ts'
import type { TestUser } from '../harness.ts'
import { type DbTest, dbTest, option } from './support.ts'

/**
 * 10,000 rows with 20 properties: filter, sort and group must stay below 300 ms on the server, permission checks
 * included. Measured through the HTTP layer of the application (without network), median of five runs after a warm-up.
 */
const ROWS = 10_000
const LIMIT_MS = 300

describe('performance with 10,000 rows', () => {
  let t: DbTest
  let database: Database
  let reader: TestUser
  const id = (name: string) => database.properties.find((p) => p.name === name)!.id
  const opts = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => option(`${prefix}${i}`, `${prefix}${i}xx`))

  beforeAll(async () => {
    t = await dbTest()
    reader = await t.app.user('Reader')
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: reader.id, role: 'view' })
      .execute()
    const statusOptions = [
      option('Open', 'stopen', { group: 'todo' }),
      option('Doing', 'stdoing', { group: 'in_progress' }),
      option('Done', 'stdone', { group: 'done' }),
    ]
    database = await t.database('Big', [
      ...['T1', 'T2', 'T3', 'T4'].map((name) => ({ name, type: 'text', config: {} })),
      ...['N1', 'N2', 'N3', 'N4'].map((name) => ({ name, type: 'number', config: {} })),
      ...['S1', 'S2', 'S3'].map((name) => ({ name, type: 'select', config: { options: opts(name.toLowerCase(), 6) } })),
      ...['M1', 'M2'].map((name) => ({ name, type: 'multi_select', config: { options: opts(name.toLowerCase(), 8) } })),
      { name: 'Status', type: 'status', config: { options: statusOptions } },
      { name: 'D1', type: 'date', config: {} },
      { name: 'D2', type: 'date', config: { withTime: true } },
      { name: 'C1', type: 'checkbox', config: {} },
      { name: 'C2', type: 'checkbox', config: {} },
      { name: 'P', type: 'person', config: {} },
      { name: 'U', type: 'url', config: {} },
    ])
    expect(database.properties).toHaveLength(20)
    const p = (name: string) => id(name)
    const started = Date.now()
    await sql`select setseed(0.42)`.execute(t.app.ctx.db)
    // Every tenth row has its own grants (only the owner), so the permission check has work to do.
    await sql`
      insert into pages (id, space_id, parent_id, position, database_id, title, properties, row_number, restricted,
        access_root, created_by, updated_by)
      select g.id, ${t.spaceId}::uuid, ${database.id}::uuid, 'a' || lpad(g.i::text, 6, '0'), ${database.id}::uuid,
        (array['Alpha', 'beta', 'Gamma', 'Äpfel', 'zeta', 'Omega'])[1 + g.i % 6] || ' ' || g.i,
        jsonb_strip_nulls(jsonb_build_object(
          ${p('T1')}::text, 'text ' || md5(g.i::text),
          ${p('T2')}::text, case when random() < 0.2 then null else (array['ab', 'cd', 'Ab cd', 'xyz'])[1 + floor(random() * 4)::int] end,
          ${p('T3')}::text, substr(md5((g.i * 7)::text), 1, 12),
          ${p('T4')}::text, 'note',
          ${p('N1')}::text, floor(random() * 100),
          ${p('N2')}::text, case when random() < 0.1 then null else round((random() * 1000)::numeric, 2) end,
          ${p('N3')}::text, g.i % 17,
          ${p('N4')}::text, random(),
          ${p('S1')}::text, case when random() < 0.1 then null else 's1' || floor(random() * 6) || 'xx' end,
          ${p('S2')}::text, 's2' || floor(random() * 6) || 'xx',
          ${p('S3')}::text, 's3' || (g.i % 6) || 'xx',
          ${p('M1')}::text, jsonb_build_array('m1' || floor(random() * 8) || 'xx', 'm1' || floor(random() * 8) || 'xx'),
          ${p('M2')}::text, case when random() < 0.5 then null else jsonb_build_array('m2' || floor(random() * 8) || 'xx') end,
          ${p('Status')}::text, (array['stopen', 'stdoing', 'stdone'])[1 + floor(random() * 3)::int],
          ${p('D1')}::text, jsonb_build_object('start', to_char(date '2030-01-01' + floor(random() * 365)::int, 'YYYY-MM-DD'), 'end', null),
          ${p('D2')}::text, jsonb_build_object('start', to_char((timestamptz '2030-01-01' + random() * interval '365 days') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'end', null),
          ${p('C1')}::text, case when random() < 0.5 then true end,
          ${p('C2')}::text, case when random() < 0.3 then true end,
          ${p('P')}::text, jsonb_build_array(${t.owner.id}::text),
          ${p('U')}::text, 'https://example.com/' || g.i
        )),
        g.i, g.i % 10 = 0, case when g.i % 10 = 0 then g.id else ${t.spaceId}::uuid end,
        ${t.owner.id}::uuid, ${t.owner.id}::uuid
      from (select gen_random_uuid() as id, i from generate_series(1, ${ROWS}) i) g`.execute(t.app.ctx.db)
    await sql`insert into grants (target_id, subject_kind, subject_id, role)
      select id, 'user', ${t.owner.id}::uuid, 'full' from pages where database_id = ${database.id}::uuid and restricted`.execute(
      t.app.ctx.db,
    )
    await sql`analyze pages`.execute(t.app.ctx.db)
    console.log(`performance: inserted ${ROWS} rows in ${Date.now() - started} ms`)
  }, 300_000)
  afterAll(() => t.close())

  async function measure(label: string, run: () => Promise<unknown>): Promise<number> {
    await run()
    const times: number[] = []
    for (let i = 0; i < 5; i++) {
      const start = performance.now()
      await run()
      times.push(performance.now() - start)
    }
    times.sort((a, b) => a - b)
    const median = times[2]!
    console.log(
      `performance: ${label}: median ${median.toFixed(1)} ms (runs ${times.map((x) => x.toFixed(0)).join(', ')})`,
    )
    return median
  }

  const queries = (): Record<string, QueryDatabase> => ({
    'filter + sort by text and number': {
      filter: {
        kind: 'and',
        items: [
          { kind: 'condition', field: id('S1'), operator: 'any_of', value: ['s10xx', 's11xx', 's12xx'] },
          { kind: 'condition', field: id('N1'), operator: 'greater', value: 20 },
          {
            kind: 'or',
            items: [
              { kind: 'condition', field: id('T2'), operator: 'contains', value: 'ab' },
              { kind: 'condition', field: id('M1'), operator: 'any_of', value: ['m11xx'] },
            ],
          },
        ],
      },
      sorts: [
        { field: 'title', direction: 'asc' },
        { field: id('N2'), direction: 'desc' },
      ],
      limit: 100,
    },
    'no filter, sort by status and date': {
      sorts: [
        { field: id('Status'), direction: 'asc' },
        { field: id('D2'), direction: 'desc' },
      ],
      limit: 100,
    },
    'relative date filter, sort by select': {
      filter: { kind: 'condition', field: id('D1'), operator: 'on_or_after', value: '2030-06-01' },
      sorts: [{ field: id('S2'), direction: 'desc' }],
      timeZone: 'Europe/Berlin',
      limit: 100,
    },
    search: { search: 'äpfel 12', limit: 100 },
  })

  it('filters and sorts in under 300 ms', async () => {
    for (const [label, query] of Object.entries(queries())) {
      const result = await t.query(database.id, query, reader)
      expect(result.rows.length).toBeGreaterThan(0)
      const median = await measure(label, () => t.query(database.id, query, reader))
      expect(median, label).toBeLessThan(LIMIT_MS)
    }
  }, 300_000)

  it('pages deep into the result in under 300 ms', async () => {
    const query = queries()['no filter, sort by status and date']!
    let cursor: string | null = null
    for (let i = 0; i < 50; i++) cursor = (await t.query(database.id, { ...query, cursor }, reader)).nextCursor
    expect(cursor).not.toBeNull()
    const median = await measure('page 51 by cursor', () => t.query(database.id, { ...query, cursor }, reader))
    expect(median).toBeLessThan(LIMIT_MS)
  }, 300_000)

  it('groups with aggregates in under 300 ms', async () => {
    const view = await t.owner.ok('POST', `/databases/${database.id}/views`, {
      name: 'Grouped',
      type: 'board',
      config: {
        groupBy: id('S2'),
        filter: { kind: 'condition', field: id('C1'), operator: 'equals', value: true },
        columns: [
          { field: id('N1'), aggregate: 'sum' },
          { field: id('N2'), aggregate: 'median' },
          { field: id('M1'), aggregate: 'count_unique' },
          { field: id('D1'), aggregate: 'max' },
        ],
      },
    })
    const summary = await t.summary(database.id, { viewId: view.id }, reader)
    expect(summary.groups.length).toBeGreaterThan(5)
    // The reader does not see every tenth row.
    const all = await t.summary(database.id, {}, reader)
    expect(all.total).toBe(ROWS - ROWS / 10)
    const median = await measure('summary grouped by select with 4 aggregates', () =>
      t.summary(database.id, { viewId: view.id }, reader),
    )
    expect(median).toBeLessThan(LIMIT_MS)
    const byMulti = await t.owner.ok('POST', `/databases/${database.id}/views`, {
      name: 'By tags',
      type: 'board',
      config: { groupBy: id('M1'), columns: [{ field: id('N2'), aggregate: 'average' }] },
    })
    const multi = await measure('summary grouped by multi-select', () =>
      t.summary(database.id, { viewId: byMulti.id }, reader),
    )
    expect(multi).toBeLessThan(LIMIT_MS)
  }, 300_000)

  it('prints the plan of the main query', async () => {
    const prepared = await prepare(
      t.app.ctx.db,
      reader.actor,
      database.id,
      queries()['filter + sort by text and number'],
    )
    const { rows } = await sql<{ 'QUERY PLAN': string }>`explain (analyze, buffers) ${hitsQuery(prepared)}`.execute(
      t.app.ctx.db,
    )
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n')
    console.log(`performance: plan of the filtered, sorted query\n${plan}`)
    expect(plan).toContain('Execution Time')
  }, 60_000)
})
