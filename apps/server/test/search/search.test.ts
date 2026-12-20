import type { Page, SearchResult, TitleHit } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type TreeTest, treeTest } from '../pages/helpers.ts'

describe('search', () => {
  let t: TreeTest
  let other: TestUser
  const search = async (q: string, extra = '') => {
    // The word list for parts of words follows content changes right after the commit.
    await t.app.ctx.bus.idle()
    return t.owner.ok<SearchResult>('GET', `/search?q=${encodeURIComponent(q)}${extra}`)
  }
  const titles = (hits: SearchResult) => hits.hits.map((hit) => hit.page.title)

  beforeAll(async () => {
    t = await treeTest({ real: true })
    other = await t.app.user('Other')
    const docs = await t.page('Documentation')
    await t.page('Server setup', docs.id, { markdown: 'How to install the Datenbankserver on a new machine.' })
    await t.page('Backups', docs.id, { markdown: 'Nightly backups of the database server run at two.' })
    await t.page('Holidays', null, { markdown: 'The office is closed between the years.' })
    await t.page('Database', null, { markdown: 'Unrelated text.' })
  })
  afterAll(() => t.close())

  it('finds words, parts of words, compound words and typing errors', async () => {
    expect(titles(await search('backups'))).toEqual(['Backups'])
    // Part of a compound word.
    expect(titles(await search('server'))).toEqual(expect.arrayContaining(['Server setup', 'Backups']))
    expect(titles(await search('bankserv'))).toEqual(['Server setup'])
    // Typing error.
    expect(titles(await search('holidyas'))).toContain('Holidays')
    expect(titles(await search('ofice'))).toContain('Holidays')
  })

  it('weighs titles more than text and marks the match in the snippet', async () => {
    const result = await search('database')
    expect(titles(result)[0]).toBe('Database')
    expect(titles(result)).toContain('Backups')
    const backups = result.hits.find((hit) => hit.page.title === 'Backups')!
    expect(backups.snippet).toContain('<<database>>')
    expect(backups.breadcrumbs.map((b) => b.title)).toEqual(['Documentation'])
    const part = await search('bankserv')
    expect(part.hits[0]!.snippet).toContain('<<Datenbankserver>>')
  })

  it('limits to a space, a subtree, titles and editors', async () => {
    const docs = (await search('documentation')).hits[0]!.page
    expect(titles(await search('server', `&under=${docs.id}`))).toEqual(
      expect.arrayContaining(['Server setup', 'Backups']),
    )
    expect(titles(await search('closed', `&under=${docs.id}`))).toEqual([])
    const elsewhere = await t.app.space({ [t.owner.id]: 'full' })
    await t.page('Server room', null, { spaceId: elsewhere })
    expect(titles(await search('server', `&spaceId=${elsewhere}`))).toEqual(['Server room'])
    expect(titles(await search('server', '&titlesOnly=true'))).toEqual(
      expect.arrayContaining(['Server setup', 'Server room']),
    )
    expect(titles(await search('server', '&titlesOnly=true'))).not.toContain('Backups')
    expect(titles(await search('server', `&editedBy=${other.id}`))).toEqual([])
    expect((await search('server', '&editedAfter=2000-01-01')).total).toBeGreaterThan(0)
    expect((await search('server', '&editedAfter=2999-01-01')).total).toBe(0)
    // `under` a page the person cannot see is refused like a missing page.
    expect((await other.request('GET', `/search?q=server&under=${docs.id}`)).status).toBe(404)
  })

  it('pages through results with a total over all pages', async () => {
    const all = await search('server')
    const first = await search('server', '&limit=1')
    const second = await search('server', '&limit=1&offset=1')
    expect(first.total).toBe(all.total)
    expect(second.total).toBe(all.total)
    expect(first.hits[0]!.page.id).not.toBe(second.hits[0]!.page.id)
    const past = await search('server', '&offset=50')
    expect(past).toEqual({ hits: [], total: all.total })
  })

  it('uses the language of the space for stems', async () => {
    const english = await t.app.space({ [t.owner.id]: 'full' })
    await t.app.ctx.db.updateTable('spaces').set({ language: 'english' }).where('id', '=', english).execute()
    await t.page('Running', null, { spaceId: english, markdown: 'The services were running smoothly.' })
    expect(titles(await search('smooth', `&spaceId=${english}`))).toEqual(['Running'])
    expect(titles(await search('service', `&spaceId=${english}`))).toEqual(['Running'])
  })

  it('finds titles by prefix and similarity, pages opened lately first, rows included', async () => {
    const quick = (q: string) => t.owner.ok<TitleHit[]>('GET', `/search/titles?q=${encodeURIComponent(q)}&limit=5`)
    expect((await quick('Holi')).map((h) => h.title)).toEqual(['Holidays'])
    expect((await quick('Hollidays')).map((h) => h.title)).toContain('Holidays')
    const a = await t.page('Planning 2030')
    const b = await t.page('Planning 2031')
    await t.owner.ok('POST', `/pages/${b.id}/visit`)
    expect((await quick('Planning')).map((h) => h.id).slice(0, 2)).toEqual([b.id, a.id])
    await t.owner.ok('POST', `/pages/${a.id}/visit`)
    expect((await quick('Planning')).map((h) => h.id).slice(0, 2)).toEqual([a.id, b.id])
    expect((await quick('')).map((h) => h.id).slice(0, 2)).toEqual([a.id, b.id])
    const database = await t.app.ctx.transaction(t.owner.actor, async (tx) => {
      const { createPage } = await import('../../src/pages/index.ts')
      const page = await createPage(tx, t.app.ctx, {
        spaceId: t.spaceId,
        parentId: null,
        title: 'Tickets',
        icon: null,
        kind: 'database',
      })
      await t.app.ctx.databases.create(tx, page.id)
      return page
    })
    const row = await t.owner.ok<Page>('POST', '/pages', {
      spaceId: t.spaceId,
      parentId: database.id,
      title: 'Ticket row',
    })
    const hits = await quick('Ticket row')
    expect(hits[0]).toMatchObject({ id: row.id, databaseId: database.id })
    expect(hits[0]!.breadcrumbs.map((b) => b.title)).toEqual(['Tickets'])
    expect(await other.ok('GET', '/search/titles?q=Ticket')).toEqual([])
  })

  it('does not find pages in the trash', async () => {
    const page = await t.page('Trashed result', null, { markdown: 'zebracrossing' })
    expect((await search('zebracrossing')).total).toBe(1)
    await t.owner.ok('DELETE', `/pages/${page.id}`)
    expect((await search('zebracrossing')).total).toBe(0)
  })

  it('builds the index again in a job after the language of a space changes and after moves', async () => {
    const lang = await t.app.space({ [t.owner.id]: 'full' }, 'Language space')
    const english = await t.app.space({ [t.owner.id]: 'full' }, 'English space')
    await t.owner.ok('PATCH', `/spaces/${english}`, { language: 'english' })
    const top = await t.page('Häuser', null, { spaceId: lang, markdown: 'Die Häuser stehen am Fluss.' })
    const below = await t.page('Unten', top.id, { spaceId: lang, markdown: 'Wir laufen schnell.' })
    await t.app.settle()
    const indexedIn = async (pageId: string, language: string) => {
      const { rows } = await sql<{
        same: boolean
      }>`select search_vector = to_tsvector(${language}::regconfig, search_text)
        as same from page_docs where page_id = ${pageId}::uuid`.execute(t.app.ctx.db)
      return rows[0]!.same
    }
    expect(await indexedIn(top.id, 'simple')).toBe(true)

    await t.owner.ok('PATCH', `/spaces/${lang}`, { language: 'german' })
    // The request leaves the work to the job.
    expect(await indexedIn(top.id, 'simple')).toBe(true)
    await t.app.settle()
    expect(await indexedIn(top.id, 'german')).toBe(true)
    expect(await indexedIn(below.id, 'german')).toBe(true)
    expect((await search('haus', `&spaceId=${lang}`)).hits.map((hit) => hit.page.id)).toContain(top.id)

    await t.owner.ok('POST', `/pages/${top.id}/move`, { spaceId: english, parentId: null })
    await t.app.settle()
    expect(await indexedIn(top.id, 'english')).toBe(true)
    expect(await indexedIn(below.id, 'english')).toBe(true)
  })
})
