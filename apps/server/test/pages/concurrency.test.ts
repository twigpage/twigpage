import type { Page, TreeNode } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type TreeTest, treeTest } from './helpers.ts'

/** Requests that run at the same time on separate connections; the tree lock must keep the tree consistent. */
describe('simultaneous tree changes', () => {
  let t: TreeTest
  beforeAll(async () => {
    t = await treeTest({ real: true })
  })
  afterAll(() => t.close())

  /** Every page's chain of parents ends, and every stored access root equals the one computed from scratch. */
  async function expectConsistent(): Promise<void> {
    const { rows } = await sql<{ id: string; stored: string; computed: string }>`
      with recursive chain as (
        select id, id as start, parent_id, restricted, 0 as depth from pages
        union all
        select p.id, chain.start, p.parent_id, p.restricted, chain.depth + 1 from pages p
          join chain on p.id = chain.parent_id
        where not chain.restricted and chain.depth < 100
      )
      select pages.id, pages.access_root as stored,
        coalesce((select c.id from chain c where c.start = pages.id and c.restricted order by c.depth limit 1),
          pages.space_id) as computed
      from pages`.execute(t.app.ctx.db)
    for (const row of rows) expect(row.stored, `access root of ${row.id}`).toBe(row.computed)
    const loops = await sql<{ id: string }>`
      with recursive up as (
        select id as start, parent_id, 0 as depth from pages
        union all select up.start, p.parent_id, up.depth + 1 from pages p join up on p.id = up.parent_id
        where up.depth < 100
      ) select distinct start as id from up where depth >= 100`.execute(t.app.ctx.db)
    expect(loops.rows).toEqual([])
  }

  it('lets only one of two opposite moves win, without a loop', async () => {
    for (let round = 0; round < 15; round++) {
      const a = await t.page(`A${round}`)
      const b = await t.page(`B${round}`)
      const [ab, ba] = await Promise.all([
        t.owner.request('POST', `/pages/${a.id}/move`, { spaceId: t.spaceId, parentId: b.id }),
        t.owner.request('POST', `/pages/${b.id}/move`, { spaceId: t.spaceId, parentId: a.id }),
      ])
      expect([ab.status, ba.status].sort()).toEqual([200, 400])
    }
    await expectConsistent()
  })

  it('keeps chains of opposite moves loop-free', async () => {
    const pages: Page[] = []
    for (let i = 0; i < 6; i++) pages.push(await t.page(`Chain${i}`, pages[i - 1]?.id ?? null))
    // Every page moves below the next one at the same time: only some can succeed.
    const replies = await Promise.all(
      pages.map((page, i) =>
        t.owner.request('POST', `/pages/${page.id}/move`, {
          spaceId: t.spaceId,
          parentId: pages[(i + 3) % pages.length]!.id,
        }),
      ),
    )
    expect(replies.every((reply) => reply.status === 200 || reply.status === 400)).toBe(true)
    await expectConsistent()
  })

  it('keeps access roots right when grants change while pages move', async () => {
    for (let round = 0; round < 10; round++) {
      const parent = await t.page(`GrantParent${round}`)
      const child = await t.page(`GrantChild${round}`, parent.id)
      const grandchild = await t.page(`GrantGrandchild${round}`, child.id)
      const target = await t.page(`GrantTarget${round}`)
      await Promise.all([
        t.owner.ok('PUT', `/pages/${parent.id}/grants`, {
          grants: [{ subject: { kind: 'user', id: t.owner.id }, role: 'full' }],
        }),
        t.owner.ok('POST', `/pages/${child.id}/move`, { spaceId: t.spaceId, parentId: target.id }),
      ])
      const row = await t.app.ctx.db
        .selectFrom('pages')
        .select('access_root')
        .where('id', '=', grandchild.id)
        .executeTakeFirstOrThrow()
      expect(row.access_root).toBe(t.spaceId)
    }
    await expectConsistent()
  })

  it('places simultaneous inserts at the same place one after the other', async () => {
    const first = await t.page('InsertFirst')
    const last = await t.page('InsertLast')
    const created = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        t.owner.ok<Page>('POST', '/pages', { spaceId: t.spaceId, title: `Inserted${i}`, after: first.id }),
      ),
    )
    const level = await t.level(t.owner)
    const start = level.indexOf('InsertFirst')
    expect(level.indexOf('InsertLast')).toBe(start + 9)
    expect(new Set(level.slice(start + 1, start + 9))).toEqual(new Set(created.map((p) => p.title)))
    const positions = await t.app.ctx.db
      .selectFrom('pages')
      .select('position')
      .where('id', 'in', [first.id, last.id, ...created.map((p) => p.id)])
      .execute()
    expect(new Set(positions.map((p) => p.position)).size).toBe(10)
  })

  it('repairs equal keys before placing a page between them', async () => {
    const space = await t.app.space({ [t.owner.id]: 'full' })
    const make = (title: string, extra: object = {}) =>
      t.owner.ok<Page>('POST', '/pages', { spaceId: space, title, ...extra })
    const a = await make('EqA')
    const b = await make('EqB')
    await make('EqC')
    // Equal keys, as an import or old data could leave them.
    await t.app.ctx.db.updateTable('pages').set({ position: 'a0' }).where('space_id', '=', space).execute()
    const order = (await t.owner.ok<TreeNode[]>('GET', `/spaces/${space}/tree`)).map((n) => n.title)
    const between = await make('EqBetween', { after: order[0] === 'EqA' ? a.id : b.id })
    const after = (await t.owner.ok<TreeNode[]>('GET', `/spaces/${space}/tree`)).map((n) => n.title)
    expect(after).toEqual([order[0], 'EqBetween', ...order.slice(1)])
    expect(between.id).toBeDefined()
    const keys = await t.app.ctx.db.selectFrom('pages').select('position').where('space_id', '=', space).execute()
    expect(new Set(keys.map((k) => k.position)).size).toBe(4)
  })

  it('does not lose a page when it is deleted while it moves', async () => {
    for (let round = 0; round < 10; round++) {
      const parent = await t.page(`DelParent${round}`)
      const child = await t.page(`DelChild${round}`, parent.id)
      const target = await t.page(`DelTarget${round}`)
      const [moved, deleted] = await Promise.all([
        t.owner.request('POST', `/pages/${child.id}/move`, { spaceId: t.spaceId, parentId: target.id }),
        t.owner.request('DELETE', `/pages/${parent.id}`),
      ])
      expect(deleted.status).toBe(200)
      const row = await t.app.ctx.db
        .selectFrom('pages')
        .select(['parent_id', 'deleted_at'])
        .where('id', '=', child.id)
        .executeTakeFirstOrThrow()
      // Either the move came first (the child escaped) or the deletion (the child went to the trash, the move failed).
      if (moved.status === 200) expect(row).toEqual({ parent_id: target.id, deleted_at: null })
      else {
        expect(moved.status).toBe(404)
        expect(row.deleted_at).not.toBeNull()
      }
    }
    await expectConsistent()
  })
})
