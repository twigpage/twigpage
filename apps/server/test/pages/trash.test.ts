import type { TrashItem } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type TreeTest, treeTest } from './helpers.ts'

describe('the trash list', () => {
  let t: TreeTest
  const COUNT = 1100
  beforeAll(async () => {
    t = await treeTest()
    // Many of them deleted in the same moment, with a time finer than a millisecond.
    await sql`insert into pages (id, space_id, position, title, access_root, deleted_at, deleted_root)
      select id, ${t.spaceId}::uuid, 'a' || n, 'Page ' || n || case when n = 7 then ' 100%' else '' end, ${t.spaceId}::uuid,
        now() - (n / 300) * interval '1.0005 seconds', id
      from (select n, gen_random_uuid() as id from generate_series(1, ${COUNT}) n) as made`.execute(t.app.ctx.db)
  })
  afterAll(() => t.close())

  const all = async (query: string, limit: number) => {
    const items: TrashItem[] = []
    let cursor: string | undefined
    for (;;) {
      const page: TrashItem[] = await t.owner.ok(
        'GET',
        `/trash?${query}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      )
      items.push(...page)
      if (page.length < limit) return items
      if (items.length > COUNT) throw new Error('The list has no end')
      cursor = page.at(-1)!.cursor
    }
  }

  it('can be read to its end', async () => {
    const items = await all(`spaceId=${t.spaceId}`, 500)
    expect(new Set(items.map((item) => item.id)).size).toBe(COUNT)
    expect(items).toHaveLength(COUNT)
    const times = items.map((item) => item.deletedAt)
    expect(times).toEqual([...times].sort().reverse())
    // Without the new parameters it answers as before.
    expect(await t.owner.ok('GET', '/trash')).toHaveLength(500)
  })

  it('finds titles, whatever signs they have', async () => {
    expect((await all('q=page%2099', 5)).map((item) => item.title).sort()).toEqual(
      ['Page 99', ...Array.from({ length: 10 }, (_, i) => `Page ${990 + i}`)].sort(),
    )
    expect((await all(`q=${encodeURIComponent('0%')}`, 5)).map((item) => item.title)).toEqual(['Page 7 100%'])
  })

  it('refuses a cursor that is none', async () => {
    expect((await t.owner.request('GET', '/trash?cursor=garbage')).status).toBe(400)
  })
})
