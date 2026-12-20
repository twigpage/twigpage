import type { SearchResult } from '@twigpage/schema/api'
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { addWords, rebuildLanguage, rebuildWords } from '../../src/search/index.ts'
import { type TreeTest, treeTest } from '../pages/helpers.ts'

/** The search index while pages change, and queries with signs that mean something to PostgreSQL. */
describe('search at the edges', () => {
  let t: TreeTest
  beforeAll(async () => {
    t = await treeTest({ real: true })
  })
  afterAll(() => t.close())

  const search = (q: string) => t.owner.ok<SearchResult>('GET', `/search?q=${encodeURIComponent(q)}`)
  const titles = async (q: string) => (await search(q)).hits.map((hit) => hit.page.title)

  it('searches for words that begin with dashes, such as options of a command', async () => {
    await t.page('Overwrite', null, { markdown: 'Run gitty push --enforce to overwrite the branch.' })
    await t.page('Normal', null, { markdown: 'Run gitty push to send the branch.' })
    await t.page('Elsewhere', null, { markdown: 'Nothing about it.' })
    await t.app.ctx.bus.idle()
    expect(await titles('--enforce')).toEqual(['Overwrite'])
    // The page without the option has most of the words, so it comes below.
    expect(await titles('gitty push --enforce')).toEqual(['Overwrite', 'Normal'])
    expect(await titles('-enforce')).toEqual(['Overwrite'])
    expect(await titles('gitty push -enforce')).toEqual(['Overwrite', 'Normal'])
  })

  it('shows pages with the exact words before pages whose title is only similar', async () => {
    await t.page('Larkspurs', null, { markdown: 'A flower.' })
    await t.page('Larkspurt garden', null, { markdown: 'Larkspurr, larkspura and more.' })
    await t.page('Shopping list', null, { markdown: 'Buy seeds of larkspurn for the shade.' })
    await t.page('Larkspurn', null, { markdown: 'Its own page.' })
    await t.app.settle()
    expect((await titles('larkspurn')).slice(0, 2)).toEqual(['Larkspurn', 'Shopping list'])
    // Parts of a title count as exact, too.
    expect((await titles('arkspurn'))[0]).toBe('Larkspurn')
  })

  it('accepts any sign', async () => {
    await t.page('Signs', null, { markdown: `C++ & C# | 50% 'quoted' "double" back\\slash (a <-> b):*` })
    await t.app.ctx.bus.idle()
    for (const q of [
      `'`,
      `"`,
      `\\`,
      `%`,
      `_`,
      `&|!`,
      `:*`,
      `<->`,
      `(((`,
      `it's \\'`,
      `a' | 'b`,
      '!!!',
      '😀',
      `x`.repeat(500),
    ])
      expect((await t.owner.request('GET', `/search?q=${encodeURIComponent(q)}`)).status, q).toBe(200)
    expect(await titles('back\\slash')).toContain('Signs')
  })

  it('adds the same new words of two pages at the same time', async () => {
    const shared = Array.from({ length: 300 }, (_, i) => `common${(i * 7919) % 100_003}`)
    const more = Array.from({ length: 6000 }, (_, i) => `other${(i * 104_729) % 1_000_003}`)
    const { db } = t.app.ctx
    const short = await t.page('Short', null, { markdown: shared.join(' ') })
    const long = await t.page('Long', null, { markdown: [...more, ...shared].join(' ') })
    await t.app.ctx.bus.idle()
    await sql`delete from search_words`.execute(db)
    // Somebody else adds one of the words and holds both back in the middle of their work.
    const client = new pg.Client({ connectionString: t.app.config.DATABASE_URL })
    await client.connect()
    await client.query('begin')
    await client.query('insert into search_words values ($1)', [shared[150]])
    const both = Promise.allSettled([addWords(db, [short.id]), addWords(db, [long.id])])
    await new Promise((resolve) => setTimeout(resolve, 500))
    await client.query('commit')
    await client.end()
    expect((await both).map((result) => result.status)).toEqual(['fulfilled', 'fulfilled'])
  })

  it('keeps the words of a page that is saved while the list is built again', async () => {
    const page = await t.page('Late', null, { markdown: 'nothing special' })
    await t.app.ctx.bus.idle()
    const client = new pg.Client({ connectionString: t.app.config.DATABASE_URL })
    await client.connect()
    await client.query('begin')
    // The rebuild has begun and waits for this transaction, which saves the page as the application does.
    await client.query('lock table page_docs in access exclusive mode')
    const rebuilt = rebuildWords(t.app.ctx.db)
    await new Promise((resolve) => setTimeout(resolve, 300))
    await client.query(
      `update page_docs set search_text = 'the quokkaword', search_vector = to_tsvector('simple', 'the quokkaword'),
        updated_at = now() where page_id = $1`,
      [page.id],
    )
    await client.query(`insert into search_words values ('quokkaword')`)
    await client.query('commit')
    await client.end()
    await rebuilt
    expect(await titles('uokkawor')).toEqual(['Late'])
  })

  it('ends with the language that was chosen last', async () => {
    const space = await t.app.space({ [t.owner.id]: 'full' })
    const page = await t.page('Häuser', null, { spaceId: space, markdown: 'Die Häuser were running' })
    await t.app.settle()
    await t.owner.ok('PATCH', `/spaces/${space}`, { language: 'german' })
    await t.app.ctx.transaction(t.owner.actor, async (tx) => {
      await tx.db.updateTable('spaces').set({ language: 'english' }).where('id', '=', space).execute()
      await rebuildLanguage(t.app.ctx, tx, { spaceId: space })
      // The job of the first change runs before the second one is committed.
      await t.app.ctx.jobs.drain()
    })
    await t.app.settle()
    const { rows } = await sql<{ same: boolean }>`select search_vector = to_tsvector('english', search_text) as same
      from page_docs where page_id = ${page.id}::uuid`.execute(t.app.ctx.db)
    expect(rows[0]!.same).toBe(true)
  })

  it('saves and finds pages with more different words than the index of one page can hold', async () => {
    const word = (i: number) => `w${i.toString(36).padStart(5, '0')}x${((i * 7919) % 1_679_616).toString(36)}`
    const words = (from: number, count: number) => Array.from({ length: count }, (_, i) => word(from + i)).join(' ')
    const page = await t.page('Dictionary', null, { markdown: `beginningword\n\n${words(0, 130_000)}` })
    await t.owner.ok('POST', `/pages/${page.id}/edits`, {
      operations: [{ op: 'append', markdown: `lastword ${words(200_000, 5000)}` }],
    })
    await t.app.settle()
    expect(await titles('beginningword')).toEqual(['Dictionary'])
    expect(JSON.stringify(await t.owner.ok('GET', `/pages/${page.id}/content?format=markdown`))).toContain('lastword')
  })

  it('always finds room for the beginning of a page, whatever the words are', async () => {
    for (const [first, length] of [
      [0x61, 2],
      [0x4e00, 1],
      [0x4e00, 2],
      [0x20000, 1],
      [0x20000, 3],
    ] as const) {
      // Words that differ in every letter, with one space between them: the most entries for their length.
      const text = Array.from({ length: 1_000_000 / (length + 1) }, (_, i) =>
        String.fromCodePoint(...Array.from({ length }, (_, k) => first + (Math.floor(i / 20_000 ** k) % 20_000))),
      ).join(' ')
      const { rows } = await sql<{ size: number }>`
        select length(page_search_vector('simple', ${text})) as size`.execute(t.app.ctx.db)
      expect(rows[0]!.size).toBeGreaterThan(100)
    }
  })
})
