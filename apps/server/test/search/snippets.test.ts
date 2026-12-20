import type { SearchResult } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type TreeTest, treeTest } from '../pages/helpers.ts'

/** What a snippet shows where the text links to a page, and what it marks of a code. */

describe('snippets', () => {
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

  const search = (q: string, as: TestUser = reader) => as.ok<SearchResult>('GET', `/search?q=${encodeURIComponent(q)}`)

  it('show the title of a linked page the reader may see, and only a sign for one the reader may not see', async () => {
    const { id: decisions } = await t.page('Open decisions', null, { spaceId: open, markdown: 'x' })
    const { id: secret } = await t.page('Secret merger', null, { spaceId: closed, markdown: 'x' })
    const { id: gone } = await t.page('Old plan', null, { spaceId: open, markdown: 'x' })
    await t.page('Payments', null, {
      spaceId: open,
      markdown: `Payment questions: read the notes in [Open decisions](page:${decisions}) and [Secret merger](page:${secret}), not in [Old plan](page:${gone}) before paying invoices.`,
    })
    await t.owner.ok('DELETE', `/pages/${gone}`)
    await t.app.settle()
    const [hit] = (await search('payment questions')).hits
    expect(hit!.snippet).toBe(
      '<<Payment>> <<questions>>: read the notes in ↗Open decisions and ↗, not in ↗ before paying invoices',
    )
    // The owner may see the hidden page.
    expect((await search('payment questions', t.owner)).hits[0]!.snippet).toContain(
      'and ↗Secret merger, not in ↗ before',
    )
    // The marks are no words: neither the sign nor the id is found.
    expect((await search(secret)).total).toBe(0)
    expect((await search(secret.replaceAll('-', ''))).total).toBe(0)
    expect((await search('↗')).total).toBe(0)
    const { rows } = await sql<{ word: string }>`select word from search_words where word like '%↗%'`.execute(
      t.app.ctx.db,
    )
    expect(rows).toEqual([])
  })

  it('show a sign, never a broken mark, where a snippet cut through a link', async () => {
    const { id: target } = await t.page('Target', null, { spaceId: open, markdown: 'x' })
    const filler = 'word '.repeat(40)
    await t.page('Long', null, { spaceId: open, markdown: `${filler}[Target](page:${target}) zzlinkend` })
    await t.app.settle()
    const { snippet } = (await search('zzlinkend')).hits[0]!
    expect(snippet).toContain('↗Target <<zzlinkend>>')
    expect(snippet).not.toMatch(/[\u{E000}-\u{E00F}]/u)
  })

  it('mark the whole code, not each of its parts elsewhere', async () => {
    await t.page('Machines', null, {
      spaceId: open,
      markdown: 'Machine A5-139 replaces A5-022, and 139 parts are left.',
    })
    await t.app.settle()
    expect((await search('A5-139')).hits[0]!.snippet).toBe('Machine <<A5-139>> replaces A5-022, and 139 parts are left')
    // A part that was searched for by itself stays marked.
    expect((await search('A5-139 A5')).hits[0]!.snippet).toContain('<<A5-139>> replaces <<A5>>-022')
  })
})
