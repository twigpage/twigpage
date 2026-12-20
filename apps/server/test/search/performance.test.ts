import type { SearchResult } from '@twigpage/schema/api'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DB } from '../../src/db/index.ts'
import { rebuildWords, searchPages } from '../../src/search/index.ts'
import type { TestUser } from '../harness.ts'
import { type TreeTest, treeTest } from '../pages/helpers.ts'

/**
 * 20,000 generated pages with text, 10 % of them with own grants the reader does not have. Prints the time of each search
 * and the query plans, so that a missing index shows up. Limits are generous because the host is shared.
 */
const PAGES = 20_000
const LIMIT_MS = 1_000

describe('search with 20,000 pages', () => {
  let t: TreeTest
  let reader: TestUser

  beforeAll(async () => {
    t = await treeTest()
    reader = await t.app.user('Reader')
    const { db } = t.app.ctx
    await db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: reader.id, role: 'view' })
      .execute()
    // Pseudo-words from a fixed vocabulary; every 100th page has a compound word, every 10th page own grants.
    await sql`create table perf_vocab as
      select i, substr(md5(i::text), 1, 4 + i % 6) as word from generate_series(1, 3000) i`.execute(db)
    await sql`insert into pages (id, space_id, parent_id, position, title, access_root, restricted)
      select ('00000000-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid, ${t.spaceId}::uuid,
        case when n > 200 then ('00000000-0000-4000-8000-' || lpad(to_hex(n / 10), 12, '0'))::uuid end,
        'a' || lpad(n::text, 6, '0'),
        (select string_agg(word, ' ') from perf_vocab v where v.i in (1 + (n * 7) % 3000, 1 + (n * 13) % 3000)),
        case when n % 10 = 0 then ('00000000-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid
          else ${t.spaceId}::uuid end,
        n % 10 = 0
      from generate_series(1, ${PAGES}) n order by n`.execute(db)
    // Children of restricted pages inherit from them.
    await sql`update pages c set access_root = p.access_root from pages p
      where c.parent_id = p.id and not c.restricted and p.restricted and c.space_id = ${t.spaceId}::uuid`.execute(db)
    await sql`insert into grants (target_id, subject_kind, subject_id, role)
      select id, 'user', ${t.owner.id}::uuid, 'full' from pages where restricted and space_id = ${t.spaceId}::uuid`.execute(
      db,
    )
    await sql`insert into page_docs (page_id, ydoc, schema_version, search_text, search_vector)
      select p.id, ''::bytea, 1, d.text, to_tsvector('simple', d.text) from pages p,
        lateral (select (select string_agg(word, ' ') from perf_vocab
          where perf_vocab.i in (select 1 + ((hashtext(p.id::text)::bigint & 2147483647) * k) % 3000 from generate_series(1, 120) k))
          || case when p.position like '%55' then ' Datenbankserver Hochverfügbarkeit' else '' end as text) d
      where p.space_id = ${t.spaceId}::uuid`.execute(db)
    await rebuildWords(db)
    // As autovacuum would: GIN indexes take new rows into a pending list first, which makes index scans look expensive.
    for (const table of ['pages', 'page_docs', 'grants', 'search_words'])
      await sql`vacuum analyze ${sql.table(table)}`.execute(db)
  }, 300_000)
  afterAll(() => t.close())

  const timed = async (path: string) => {
    const started = performance.now()
    const reply = await reader.request<SearchResult>('GET', path)
    const ms = Math.round(performance.now() - started)
    expect(reply.status).toBe(200)
    return { ms, body: reply.body }
  }

  it('answers common words, rare words, parts of words and typing errors quickly', async () => {
    const common = await t.app.ctx.db
      .selectFrom(sql<{ word: string }>`(select word from perf_vocab where i = 1 + (7 * 7) % 3000)`.as('v'))
      .select('word')
      .executeTakeFirstOrThrow()
    const queries = [
      `/search?q=${common.word}`,
      '/search?q=bankserv',
      '/search?q=datenbankserver',
      '/search?q=datenbnkserver',
      // Few pages have all of these, so pages with most of them are looked up as well.
      `/search?q=${encodeURIComponent(`how do the ${common.word} bankserv zebra datenbnkserver work`)}`,
      // No page has most of these: the pages with the words that say most are looked up as well.
      `/search?q=${encodeURIComponent(`can I use the ${common.word} bankserv without zebra unicorn quokka`)}`,
      '/search?q=%22datenbankserver%20hochverf%C3%BCgbarkeit%22',
      `/search?q=${common.word}&titlesOnly=true`,
      `/search/titles?q=${common.word.slice(0, 3)}`,
      `/search/titles?q=${common.word}`,
    ]
    const report: string[] = []
    for (const query of queries) {
      await timed(query)
      const { ms, body } = await timed(query)
      const count = Array.isArray(body) ? body.length : body.total
      report.push(`${String(ms).padStart(5)} ms  ${count} results  ${query}`)
      expect(ms, query).toBeLessThan(LIMIT_MS)
    }
    console.log(`Search timings with ${PAGES} pages:\n${report.join('\n')}`)
    const parts = await timed('/search?q=bankserv')
    // 200 pages carry the compound word, none of them below a page with own grants.
    expect(parts.body.total).toBe(200)
  })

  it('uses the indexes (plans printed)', async () => {
    const captured: { sql: string; parameters: readonly unknown[] }[] = []
    const logged = new Kysely<DB>({
      dialect: new PostgresDialect({ pool: t.app.ctx.pool }),
      log: (event) => {
        if (event.level === 'query') captured.push(event.query)
      },
    })
    for (const q of ['datenbankserver', 'bankserv']) {
      captured.length = 0
      await searchPages(logged, reader.actor, { q, titlesOnly: false, limit: 20, offset: 0 })
      const main = captured.find((query) => query.sql.includes('ts_headline'))!
      const plan = await t.app.ctx.pool.query(`explain (analyze, buffers, costs off) ${main.sql}`, [...main.parameters])
      const text = plan.rows.map((row: Record<string, string>) => row['QUERY PLAN']).join('\n')
      console.log(`Plan for "${q}":\n${text}`)
      expect(text).toMatch(/Bitmap Index Scan on page_docs_search_vector_idx/)
      expect(text).not.toMatch(/Seq Scan on page_docs/)
    }
  })
})
