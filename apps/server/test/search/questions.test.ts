import type { SearchResult } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type TreeTest, treeTest } from '../pages/helpers.ts'

/** Whole questions, whose words are not all on any page: the pages with the words that say most. */

const FAQ = [
  '## Does the garden planner work offline?',
  'Yes. The garden planner keeps your beds on your device, also for private use.',
  '## What happens if too few testers join?',
  'Then the trial waits a month, and the testers hear about it.',
].join('\n\n')

describe('a question that no page answers word for word', () => {
  let t: TreeTest
  beforeAll(async () => {
    t = await treeTest({ real: true })
    await t.page('Questions', null, { markdown: FAQ })
    // Common words: several pages have them, so they say less than the rare ones.
    for (let i = 0; i < 6; i++)
      await t.page(`Sync ${i}`, null, { markdown: `The calendar needs an internet connection to sync, step ${i}.` })
    await t.page('Mode', null, { markdown: 'The dark mode is chosen in the settings.' })
    await t.app.settle()
  }, 60_000)
  afterAll(() => t.close())

  const search = (q: string) => t.owner.ok<SearchResult>('GET', `/search?q=${encodeURIComponent(q)}`)

  it('finds the page with the rare words first, marked with the words it does not have', async () => {
    const { hits, total } = await search('Can I use the garden planner without internet connection?')
    expect(hits[0]!.page.title).toBe('Questions')
    expect(hits[0]!.match).toBe('partial')
    expect(hits[0]!.missing).toEqual(['without', 'internet', 'connection'])
    expect(hits[0]!.snippet).toContain('<<garden>> <<planner>>')
    // Pages that only have the common words say far less, and are left out.
    expect(total).toBe(1)
    const testers = await search('What happens if too few testers sign up?')
    expect(testers.hits.map((hit) => hit.page.title)).toEqual(['Questions'])
    expect(testers.hits[0]!.missing).toEqual(['sign'])
  })

  it('takes a word with a typing error beside a word that is on another page', async () => {
    const { hits } = await search('offlne mode')
    expect(hits.map((hit) => hit.page.title).sort()).toEqual(['Mode', 'Questions'])
    expect(hits.every((hit) => hit.match === 'partial')).toBe(true)
  })

  it('keeps searches that find something as they were', async () => {
    const { hits } = await search('garden planner')
    expect(hits.map((hit) => [hit.page.title, hit.match, hit.missing])).toEqual([['Questions', 'complete', undefined]])
    // Most of the words are enough as before: the common words find their pages, the rare one is not needed.
    const most = await search('internet connection sync garden')
    expect(most.hits.every((hit) => hit.page.title.startsWith('Sync'))).toBe(true)
    expect(most.hits[0]!.missing).toEqual(['garden'])
    expect((await search('zebra unicorn')).total).toBe(0)
  })
})
