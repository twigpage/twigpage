import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { SCHEMA_VERSION, type TwigpagePartialBlock } from '@twigpage/schema/editor'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPool, migrate } from '../../src/db/index.ts'
import { DERIVE_VERSION, type Derived, runTask } from '../../src/docs/tasks.ts'
import { blocksToState } from '../../src/docs/ydoc.ts'
import { createDatabase, createTestApp, databaseUrl, dropDatabase, type TestApp } from '../harness.ts'
import { schemaDifference, schemaOf } from './catalog.ts'

/*
 * An installation that has data and gets the newer migrations one after another, against one that gets all of them in
 * one go. `upgrade/0001.sql` fills every table of the first migration; the other files of `upgrade/` add rows to
 * tables that later migrations bring, right after the migration of the same number.
 */
const MIGRATIONS = new URL('../../src/db/migrations/', import.meta.url)
const STEPS = new URL('./upgrade/', import.meta.url)

const U = (n: number) => `10000000-0000-7000-8000-${String(n).padStart(12, '0')}`
const S = (n: number) => `30000000-0000-7000-8000-${String(n).padStart(12, '0')}`
const P = (n: number) => `40000000-0000-7000-8000-${String(n).padStart(12, '0')}`
const ADA = U(1)
const BEN = U(2)

const text = (value: string) => ({ type: 'text', text: value, styles: {} })
/** Page contents; every other page has an empty document, as the application gives one to every page. */
const DOCUMENTS: Record<string, TwigpagePartialBlock[]> = {
  [P(1)]: [
    { id: 'rules', type: 'heading', props: { level: 2 }, content: 'Quarterly travel rules' },
    { id: 'trains', type: 'paragraph', content: 'Night trains count as a hotel night. Book through the portal.' },
    {
      id: 'ask',
      type: 'paragraph',
      content: [
        text('Ask '),
        { type: 'userMention', props: { userId: BEN } },
        text(' about receipts, see '),
        { type: 'pageMention', props: { pageId: P(3), blockId: '' } },
        text('.'),
      ],
    },
  ] as TwigpagePartialBlock[],
  [P(2)]: [{ id: 'ahead', type: 'paragraph', content: 'Book trains at least two weeks ahead.' }],
  [P(3)]: [{ id: 'month', type: 'paragraph', content: 'Receipts go to the finance team within a month.' }],
  [P(11)]: [{ id: 'kickoff', type: 'paragraph', content: 'Kick-off in April.' }],
  [P(30)]: [{ id: 'monat', type: 'paragraph', content: 'Die Reisekostenabrechnung kommt monatlich.' }],
  [P(50)]: [{ id: 'plan', type: 'paragraph', content: 'The plan from last year.' }],
}
const DRAFT: TwigpagePartialBlock[] = [{ id: 'rules', type: 'heading', props: { level: 2 }, content: 'Travel rules' }]

type Client = pg.PoolClient

/** Releases the connection also after an error: a pool waits for its connections before it ends. */
async function withClient<T>(pool: pg.Pool, run: (client: Client) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    return await run(client)
  } finally {
    client.release()
  }
}

/** Writes documents as the application stores them: state, search text and vector, links. */
async function writeDocuments(client: Client): Promise<void> {
  const { rows } = await client.query<{ id: string }>('select id from pages order by id')
  for (const { id } of rows) {
    const state = blocksToState(DOCUMENTS[id] ?? [])
    const derived = runTask({ kind: 'derive', state }) as Derived
    // Before 0007 the application used to_tsvector itself.
    await client.query(
      `insert into page_docs (page_id, ydoc, revision, schema_version, search_text, search_vector, derive_version,
        updated_at)
      select $1, $2, 4, $3, $4, to_tsvector(s.language, $4), $5, p.updated_at
      from pages p join spaces s on s.id = p.space_id where p.id = $1`,
      [id, Buffer.from(state), SCHEMA_VERSION, derived.text, DERIVE_VERSION],
    )
    for (const link of derived.links)
      await client.query(
        'insert into page_links (from_page, to_page, from_block, to_block, kind) values ($1, $2, $3, $4, $5)',
        [id, link.toPage, link.fromBlock, link.toBlock, link.kind],
      )
  }
  const versions = [
    ['43000000-0000-7000-8000-000000000001', 'auto', null, DRAFT, 1, '2026-01-10 10:00+00'],
    ['43000000-0000-7000-8000-000000000002', 'named', 'Before review', DOCUMENTS[P(1)]!, 3, '2026-02-19 10:00+00'],
  ] as const
  for (const [id, kind, name, blocks, revision, at] of versions)
    await client.query(
      `insert into page_versions (id, page_id, created_at, kind, name, title, icon, properties, ydoc, schema_version,
        revision, authors, created_by)
      values ($1, $2, $3, $4, $5, 'Travel rules', '🧳', '{}', $6, $7, $8, $9, $10)`,
      [
        id,
        P(1),
        at,
        kind,
        name,
        Buffer.from(blocksToState(blocks)),
        SCHEMA_VERSION,
        revision,
        JSON.stringify([{ userId: ADA, agent: false }]),
        ADA,
      ],
    )
}

interface Snapshot {
  table: string
  columns: string[]
  rows: string[]
}

/** Every row of every table, with the columns the table has now. */
async function snapshot(client: Client): Promise<Snapshot[]> {
  const { rows: columns } = await client.query<{ table: string; columns: string[] }>(`
    select c.relname as table, array_agg(a.attname::text order by a.attnum) as columns
    from pg_class c join pg_attribute a on a.attrelid = c.oid
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
      and c.relname <> 'schema_migrations'
    group by c.relname`)
  const tables: Snapshot[] = []
  for (const { table, columns: names } of columns)
    tables.push({ table, columns: names, rows: await rowsOf(client, table, names) })
  return tables
}

async function rowsOf(client: Pick<pg.Pool, 'query'>, table: string, columns: readonly string[]): Promise<string[]> {
  const list = columns.map((column) => `"${column}"`).join(', ')
  const { rows } = await client.query<{ row: string }>(`select row(${list})::text as row from "${table}" order by 1`)
  return rows.map((row) => row.row)
}

describe('upgrade of a database with data', { timeout: 60_000 }, () => {
  let fresh = ''
  let upgraded = ''
  let freshSchema: string[] = []
  let upgradedSchema: string[] = []
  let files: string[] = []
  let applied: string[] = []
  const snapshots: Snapshot[] = []
  let pool: pg.Pool | null = null
  let app: TestApp | null = null

  beforeAll(async () => {
    fresh = await createDatabase()
    upgraded = await createDatabase()
    const once = createPool(databaseUrl(fresh), 1)
    try {
      await migrate(once)
      freshSchema = await withClient(once, schemaOf)
    } finally {
      await once.end()
    }

    pool = createPool(databaseUrl(upgraded), 2)
    files = (await readdir(MIGRATIONS)).filter((name) => name.endsWith('.sql')).sort()
    for (const name of files) {
      await migrate(pool, undefined, { to: name })
      const step = new URL(`${name.slice(0, 4)}.sql`, STEPS)
      if (!existsSync(step)) continue
      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query(await readFile(step, 'utf8'))
        if (name === files[0]) await writeDocuments(client)
        await client.query('commit')
        snapshots.push(...(await snapshot(client)))
      } catch (error) {
        await client.query('rollback')
        throw new Error(`Fixture ${name.slice(0, 4)}.sql failed: ${(error as Error).message}`, { cause: error })
      } finally {
        client.release()
      }
    }
    upgradedSchema = await withClient(pool, schemaOf)
    applied = (await pool.query<{ name: string }>('select name from schema_migrations order by name')).rows.map(
      (row) => row.name,
    )
  })

  afterAll(async () => {
    await pool?.end()
    await app?.close()
    for (const name of [fresh, upgraded]) if (name) await dropDatabase(name)
  })

  const query = async <T extends object>(text: string, values: unknown[] = []): Promise<T[]> =>
    (await pool!.query<T>(text, values)).rows

  it('ends with the same schema as a database migrated in one go', () => {
    expect(applied).toEqual(files)
    expect(upgradedSchema.length).toBeGreaterThan(100)
    const difference = schemaDifference(freshSchema, upgradedSchema)
    expect(difference, `The schemas differ:\n${difference}`).toBe('')
  })

  it('keeps every row and value, and derives what the migrations derive', async () => {
    // Every row as it was after each step of the fixture, in the columns the table had then, is still there unchanged.
    // Rows that came later are counted below.
    for (const before of snapshots) {
      const after = await rowsOf(pool!, before.table, before.columns)
      const lost = before.rows.filter((row) => !after.includes(row))
      expect(lost, `${before.table} lost or changed rows`).toEqual([])
    }
    const counts = Object.fromEntries(
      (
        await query<{ table: string; count: number }>(`
          select c.relname as table, (xpath('/row/n/text()',
            query_to_xml(format('select count(*) as n from %I', c.relname), false, true, '')))[1]::text::int as count
          from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
            and c.relname <> 'schema_migrations'`)
      ).map((row) => [row.table, row.count]),
    )
    expect(counts).toEqual({
      api_tokens: 2,
      audit_log: 5,
      comment_reactions: 1,
      comment_threads: 2,
      comments: 3,
      databases: 3,
      event_cursors: 3,
      events: 6,
      favorites: 3,
      files: 3,
      grants: 10,
      group_members: 3,
      groups: 2,
      import_items: 2,
      import_runs: 3,
      known_mentions: 1,
      login_attempts: 1,
      notifications: 2,
      page_docs: 17,
      page_links: 1,
      page_pending_authors: 1,
      page_versions: 2,
      page_visits: 3,
      pages: 17,
      properties: 12,
      property_log: 6,
      publish_old_targets: 1,
      publish_paths: 3,
      publish_runs: 4,
      publish_sites: 3,
      relations: 2,
      saved_changes: 1,
      search_words: counts['search_words'],
      sessions: 1,
      spaces: 4,
      users: 4,
      verifications: 2,
      views: 4,
      watches: 2,
      webhook_deliveries: 3,
      webhooks: 2,
    })

    // 0002: the notification producer starts after the events that are stored already.
    expect(await query('select consumer, seq from event_cursors order by consumer')).toEqual([
      { consumer: 'notifications', seq: 6 },
      { consumer: 'publishing', seq: 6 },
      { consumer: 'webhooks', seq: 3 },
    ])
    // 0005: earlier runs handled no particular state and were no full uploads; earlier addresses are not current.
    expect(await query(`select id, wanted, full_upload, requested_by from publish_runs order by id`)).toEqual([
      { id: '73000000-0000-7000-8000-000000000001', wanted: 0, full_upload: false, requested_by: null },
      { id: '73000000-0000-7000-8000-000000000002', wanted: 0, full_upload: false, requested_by: null },
      { id: '73000000-0000-7000-8000-000000000003', wanted: 0, full_upload: false, requested_by: null },
      { id: '73000000-0000-7000-8000-000000000004', wanted: 4, full_upload: true, requested_by: ADA },
    ])
    expect(await query('select path, current, url from publish_paths order by path collate "C"')).toEqual([
      { path: 'travel-rules.html', current: false, url: null },
      { path: 'travel-rules/booking.html', current: true, url: 'https://travel.example.com/travel-rules/booking' },
      { path: 'travel.html', current: false, url: null },
    ])
    // 0008: the words of all titles and the words of texts in spaces with a language as written, next to the old
    // stems. Words of texts in spaces without a language come with the nightly rebuild, see `search/words.ts`.
    const words = (await query<{ word: string }>('select word from search_words')).map((row) => row.word)
    expect(words).toEqual(
      expect.arrayContaining([
        'reisekostenabrechnung',
        'reisekostenabrechn',
        'monatlich',
        'monat',
        'die',
        'kommt',
        'travel',
        'rules',
        'booking',
        'expenses',
        'projects',
        'alpha',
        'reading',
        'list',
        'field',
        'birds',
      ]),
    )
    // 0009: a site whose runs never got further than the queue has never used its target.
    expect(await query('select name, target_used from publish_sites order by name')).toEqual([
      { name: 'Expenses', target_used: false },
      { name: 'Project list', target_used: false },
      { name: 'Travel guide', target_used: true },
    ])
    // 0010: the database of each logged property, where only one can be meant.
    expect(await query('select id, database_id from property_log order by id')).toEqual([
      { id: '42000000-0000-7000-8000-000000000001', database_id: null },
      { id: '42000000-0000-7000-8000-000000000002', database_id: P(10) },
      { id: '42000000-0000-7000-8000-000000000003', database_id: P(10) },
      { id: '42000000-0000-7000-8000-000000000004', database_id: null },
      { id: '42000000-0000-7000-8000-000000000005', database_id: P(20) },
      { id: '42000000-0000-7000-8000-000000000006', database_id: null },
    ])
    // 0011: who deleted a space last, from the audit log.
    expect(await query('select name, deleted_by, purging_since from spaces order by position')).toEqual([
      { name: 'Handbook', deleted_by: null, purging_since: null },
      { name: 'Handbuch', deleted_by: null, purging_since: null },
      { name: 'Archive', deleted_by: BEN, purging_since: null },
      { name: 'Old drafts', deleted_by: null, purging_since: null },
    ])
    // 0013: the marks of links are no words, whatever the locale.
    const [travel] = await query<{ text: string; vector: string; words: string[] }>(
      `select d.search_text as text, d.search_vector::text as vector,
        array(select lexeme from unnest(page_search_vector('simple', d.search_text))) as words
      from page_docs d where d.page_id = $1`,
      [P(1)],
    )
    expect(travel!.text).toContain('↗')
    expect(travel!.words).toEqual(expect.arrayContaining(['quarterly', 'night', 'receipts']))
    expect(travel!.words.filter((word) => /[\u{2197}\u{E000}-\u{E00F}]/u.test(word))).toEqual([])
    // 0014: entries from before the column have no address.
    expect(await query('select count(*)::int as n from audit_log where ip is not null')).toEqual([{ n: 0 }])
  })

  it('runs the application on the upgraded database', async () => {
    await pool!.end()
    pool = null
    app = await createTestApp({ database: upgraded })
    upgraded = ''
    const ada = await app.signIn(ADA)
    const ben = await app.signIn(BEN)

    const content = await ada.ok('GET', `/pages/${P(1)}/content`)
    expect(content.title).toBe('Travel rules')
    expect(content.markdown).toContain('Night trains count as a hotel night.')
    expect(content.markdown).toContain('Expenses')

    const search = async (q: string) =>
      (await ada.ok('GET', `/search?q=${encodeURIComponent(q)}`)).hits.map(
        (hit: { page: { id: string } }) => hit.page.id,
      )
    expect(await search('night trains')).toContain(P(1))
    expect(await search('Reisekostenabrechnung')).toContain(P(30))
    expect(await search('Rechnung')).toContain(P(30))

    const projects = await ada.ok('POST', `/databases/${P(10)}/query`, {})
    const alpha = projects.rows.find((row: { id: string }) => row.id === P(11))
    expect(projects.rows.map((row: { id: string }) => row.id).sort()).toEqual([P(11), P(12)])
    expect(alpha.properties).toMatchObject({
      budg: 1200.5,
      stag: 'doin',
      due1: { start: '2026-04-30', end: null },
      ownr: [BEN],
      tags: ['tagr', 'tagb'],
      task: [P(21), P(22)],
    })
    const tasks = await ada.ok('POST', `/databases/${P(20)}/query`, {})
    expect(tasks.rows.find((row: { id: string }) => row.id === P(21)).properties.cnt1).toEqual({
      kind: 'number',
      value: 1200.5,
    })

    const page = await ben.ok('POST', '/pages', {
      spaceId: S(1),
      parentId: P(1),
      title: 'Hotels',
      markdown: 'Hotels near the station.',
    })
    expect((await ben.ok('GET', `/pages/${page.id}/content`)).markdown).toContain('Hotels near the station.')
    await ben.ok('PATCH', `/pages/${P(12)}/properties`, { set: { budg: 300 } })
    const log = await ben.ok('GET', `/pages/${P(12)}/property-log`)
    expect(log.items[0]).toMatchObject({ field: 'budg', oldValue: null, newValue: 300 })
    expect(
      (await app.ctx.db.selectFrom('pages').select('properties').where('id', '=', P(12)).executeTakeFirstOrThrow())
        .properties,
    ).toEqual({ stag: 'todo', budg: 300 })

    const threads = await ada.ok('GET', `/pages/${P(1)}/threads`)
    expect(JSON.stringify(threads)).toContain('Yes, up to the hotel rate.')
  })
})
