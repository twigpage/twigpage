import type { SearchResult } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

let app: TestApp
let user: TestUser
beforeAll(async () => {
  app = await createTestApp()
  user = await app.user('Ada')
  await app.space({ [user.id]: 'full' })
})
afterAll(() => app.close())

describe('search', () => {
  it('keeps the work for one long query bounded', async () => {
    // 125 different words of three letters fill the 500 characters a query may have.
    const words = Array.from({ length: 125 }, (_, i) =>
      `w${String(i).padStart(2, '0')}`.replaceAll(/\d/g, (d) => 'abcdefghij'[Number(d)]!),
    )
    const q = words.join(' ').slice(0, 500)
    // A wiki with much text knows lexemes for nearly every part of a word.
    await sql`insert into search_words (word) select unnest(${words.map((word) => `${word}ing`)}::text[])`.execute(
      app.ctx.db,
    )
    let queries = 0
    const count = () => void queries++
    app.ctx.pool.on('acquire', count)
    const reply = await user.request('GET', `/search?q=${encodeURIComponent(q)}`)
    app.ctx.pool.off('acquire', count)
    expect(reply.status).toBe(200)
    expect(queries).toBeLessThan(20)
  })

  it('lets nothing of hidden pages show in the answer to a question that no page has all words of', async () => {
    const reader = await app.user('Reader')
    const open = await app.space({ [user.id]: 'full', [reader.id]: 'view' }, 'Open')
    const closed = await app.space({ [user.id]: 'full' }, 'Closed')
    const page = (spaceId: string, title: string, markdown: string) =>
      user.ok('POST', '/pages', { spaceId, parentId: null, title, markdown })
    await page(open, 'Planner', 'The garden planner works offline.')
    for (let i = 0; i < 3; i++) await page(open, `Sync ${i}`, `The calendar needs an internet connection, part ${i}.`)
    await page(open, 'Mode', 'The dark mode.')
    await app.settle()
    const queries = [
      'Can I use the garden planner without internet connection?',
      'garden planner internet zebra',
      'offlne mode',
      'without internet',
    ]
    const ask = async () => {
      const answers: unknown[] = []
      for (const q of queries)
        for (const more of ['', '&limit=1', '&limit=1&offset=1'])
          answers.push(await reader.ok<SearchResult>('GET', `/search?q=${encodeURIComponent(q)}${more}`))
      return answers
    }
    const before = await ask()
    expect((before[0] as SearchResult).hits[0]!.page.title).toBe('Planner')
    // Hidden pages with all words, pages that would make the rare words common or the common ones rare, typing errors.
    await page(closed, 'All of it', 'Can I use the garden planner without internet connection? Yes, offline mode.')
    for (let i = 0; i < 30; i++) await page(closed, `Garden ${i}`, `garden planner garden ${i}`)
    for (let i = 0; i < 10; i++) await page(closed, `Without ${i}`, 'without without zebra internet internet')
    await page(closed, 'Modes', 'offline offlne mode modes')
    await app.settle()
    expect(await ask()).toEqual(before)
  })
})
