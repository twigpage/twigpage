import type { Page } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newIds } from '../../src/core/ids.ts'
import { type TreeTest, treeTest } from './helpers.ts'

/** More pages than a statement may have parameters (65,535), and trees deeper than anybody would build by hand. */
describe('very many pages at once', () => {
  let t: TreeTest
  beforeAll(async () => {
    t = await treeTest({ real: true })
  })
  afterAll(() => t.close())

  /** Pages below `parentId`, with `position` for each number from 1. */
  const insertChildren = async (
    parentId: string,
    count: number,
    position = sql`'a' || lpad(i.n::text, 8, '0') || '1'`,
  ) => {
    const ids = newIds(count)
    await sql`insert into pages (id, space_id, parent_id, position, title, access_root)
      select i.id, ${t.spaceId}::uuid, ${parentId}::uuid, ${position}, 'Page ' || i.n, ${t.spaceId}::uuid
      from unnest(${ids}::uuid[]) with ordinality as i(id, n)`.execute(t.app.ctx.db)
    return ids
  }
  const count = async (parentId: string) => {
    const { rows } = await sql<{ live: number; all: number }>`
      select count(*)::int as all, (count(*) filter (where deleted_at is null))::int as live from pages
      where parent_id = ${parentId}::uuid`.execute(t.app.ctx.db)
    return rows[0]!
  }

  it('copies a chain of 1,010 pages completely', async () => {
    const DEPTH = 1010
    const top = await t.page('Deep')
    const ids = [top.id, ...newIds(DEPTH)]
    await sql`insert into pages (id, space_id, parent_id, position, title, access_root)
      select i.id, ${t.spaceId}::uuid, i.parent, 'a0', 'Level ' || i.n, ${t.spaceId}::uuid
      from unnest(${ids.slice(1)}::uuid[], ${ids.slice(0, -1)}::uuid[]) with ordinality as i(id, parent, n)`.execute(
      t.app.ctx.db,
    )
    const copy = await t.owner.ok<Page>('POST', `/pages/${top.id}/duplicate`, { withChildren: true })
    const { rows } = await sql<{ title: string }>`
      with recursive tree as (
        select id, title, 0 as depth from pages where id = ${copy.id}::uuid
        union all select p.id, p.title, tree.depth + 1 from pages p join tree on p.parent_id = tree.id
      ) select title from tree order by depth`.execute(t.app.ctx.db)
    expect(rows.map((row) => row.title)).toEqual([
      'Deep (copy)',
      ...Array.from({ length: DEPTH }, (_, i) => `Level ${i + 1}`),
    ])
  }, 60_000)

  it('places a page among 33,000 others of which two have the same key', async () => {
    const parent = await t.page('Many siblings')
    const ids = await insertChildren(parent.id, 33_000, sql`'a' || lpad(greatest(i.n, 2)::text, 8, '0') || '1'`)
    const page = await t.owner.ok<Page>('POST', '/pages', {
      spaceId: t.spaceId,
      parentId: parent.id,
      title: 'Between',
      after: ids[0],
    })
    const { rows } = await sql<{ id: string }>`select id from pages where parent_id = ${parent.id}::uuid
      order by position collate "C", id limit 4`.execute(t.app.ctx.db)
    expect(rows.map((row) => row.id)).toEqual([ids[0], page.id, ids[1], ids[2]])
  }, 60_000)

  it('deletes and restores a page with 70,000 below it, also for good', async () => {
    const parent = await t.page('Very large')
    await insertChildren(parent.id, 70_000)
    await t.owner.ok('DELETE', `/pages/${parent.id}`)
    expect(await count(parent.id)).toEqual({ all: 70_000, live: 0 })
    await t.owner.ok('POST', `/pages/${parent.id}/restore`)
    expect(await count(parent.id)).toEqual({ all: 70_000, live: 70_000 })
    const other = await t.app.space({ [t.owner.id]: 'full' }, 'Elsewhere')
    await t.owner.ok('POST', `/pages/${parent.id}/move`, { spaceId: other, parentId: null })
    await t.owner.ok('DELETE', `/pages/${parent.id}`)
    const admin = await t.app.user('Administrator', { admin: true })
    await admin.ok('DELETE', `/pages/${parent.id}/permanently`)
    expect(await count(parent.id)).toEqual({ all: 0, live: 0 })
    await t.app.settle()
    // Some 30 seconds, most of them for deleting so many rows for good.
  }, 240_000)
})
