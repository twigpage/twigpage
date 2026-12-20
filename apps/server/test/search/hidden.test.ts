import type { SearchResult } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type TreeTest, treeTest } from '../pages/helpers.ts'

/**
 * Nobody may notice what hidden pages contain. Search uses a list with the words of all pages, so each test asks, saves
 * hidden pages and asks again: the complete answers must be the same.
 */
describe('hidden pages and search', () => {
  let t: TreeTest
  let reader: TestUser
  let open: string
  let closed: string
  beforeAll(async () => {
    t = await treeTest({ real: true })
    reader = await t.app.user('Reader')
    open = await t.app.space({ [t.owner.id]: 'full', [reader.id]: 'view' }, 'Open')
    closed = await t.app.space({ [t.owner.id]: 'full' }, 'Closed')
  })
  afterAll(() => t.close())

  const visible = (title: string, markdown: string) => t.page(title, null, { spaceId: open, markdown })
  const hide = async (title: string, markdown: string, spaceId = closed) => {
    await t.page(title, null, { spaceId, markdown })
    await t.app.settle()
  }
  const search = (q: string) => reader.ok<SearchResult>('GET', `/search?q=${encodeURIComponent(q)}`)
  const quick = (q: string) => reader.ok('GET', `/search/titles?q=${encodeURIComponent(q)}`)
  const ask = async (queries: string[]) => {
    const answers = []
    for (const q of queries) answers.push(q, await search(q), await quick(q))
    return answers
  }
  /** `ab`, `ac`, …: as many different beginnings as wanted. */
  const beginnings = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      String.fromCharCode(97 + (Math.floor(i / 26) % 26), 97 + (i % 26), 97 + (Math.floor(i / 676) % 26)),
    )

  it('do not push out words that contain the term', async () => {
    await visible('Cellar', 'Ein Kellerdeckenholzbalken und ein Stahlbalken.')
    await t.app.settle()
    const before = await ask(['balken', 'holzbalken'])
    expect((await search('balken')).hits.map((hit) => hit.page.title)).toEqual(['Cellar'])
    await hide(
      'Beams',
      beginnings(700)
        .map((beginning) => `${beginning}balken`)
        .join(' '),
    )
    expect(await ask(['balken', 'holzbalken'])).toEqual(before)
  })

  it('do not push out words with typing errors', async () => {
    await visible('Warehouse', 'The warehouse is closed.')
    await t.app.settle()
    const before = await ask(['warehuose', 'warehouze'])
    expect((await search('warehouze')).hits.map((hit) => hit.page.title)).toEqual(['Warehouse'])
    await hide(
      'Nearly the same',
      beginnings(300)
        .map((ending) => `warehouz${ending}`)
        .join(' '),
    )
    expect(await ask(['warehuose', 'warehouze'])).toEqual(before)
  })

  it('do not change the order of the hits', async () => {
    await visible('First', 'A lantern. The streetlantern and the lanterns are on.')
    await visible('Second', 'Lantern, lantern, lantern.')
    await visible('Third', 'The gardenlantern and the streetlantern, streetlantern.')
    await visible('Lanterns', 'Nothing else.')
    await t.app.settle()
    const queries = ['lantern', 'lanterns', 'lantren', 'streetlantern garden', 'the lantern on']
    const before = await ask(queries)
    await hide('Lights', `Lanternfish lanternes lanterm lanten ${beginnings(80).join('lantern ')}lantern`)
    expect(await ask(queries)).toEqual(before)
  })

  it('do not decide which words a hit needs', async () => {
    await visible('Number', 'Half a litre.')
    await t.app.settle()
    const queries = ['½ litre', 'litre ½cup', '"½" litre']
    const before = await ask(queries)
    await hide('Cups', 'Take ½ or ½cup and x½cup.')
    expect(await ask(queries)).toEqual(before)
  })

  it('do not show by their language that they exist', async () => {
    await visible('Houses', 'Das Haus steht am Fluss, continu et stable.')
    await t.app.settle()
    const queries = ['continuellement', 'stablement', '"et"', 'et stable']
    const before = await ask(queries)
    const french = await t.app.space({ [t.owner.id]: 'full' }, 'Closed and French')
    await t.owner.ok('PATCH', `/spaces/${french}`, { language: 'french' })
    await hide('Maisons', 'Les maisons sont belles.', french)
    expect(await ask(queries)).toEqual(before)
  })
})
