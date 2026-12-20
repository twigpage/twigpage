import type { Database, Property } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppContext } from '../../src/core/context.ts'
import type { TestUser } from '../harness.ts'
import { type DbTest, dbTest, option } from './support.ts'

/** Simultaneous writers on one row: nothing may get lost, and every change is logged. */
describe('simultaneous edits', () => {
  let t: DbTest
  let database: Database
  let writers: TestUser[]
  const options = Array.from({ length: 20 }, (_, i) => option(`O${i}`, `opt${String(i).padStart(2, '0')}`))

  beforeAll(async () => {
    t = await dbTest()
    writers = []
    for (let i = 0; i < 20; i++) {
      const user = await t.app.user(`Writer ${i}`)
      await t.app.ctx.db
        .insertInto('grants')
        .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: user.id, role: 'edit' })
        .execute()
      writers.push(user)
    }
    database = await t.database('Busy', [
      ...Array.from({ length: 20 }, (_, i) => ({ name: `N${i}`, type: 'number', config: {} })),
      { name: 'Tags', type: 'multi_select', config: { options } },
      { name: 'People', type: 'person', config: {} },
      { name: 'Shared', type: 'text', config: {} },
    ])
  })
  afterAll(() => t.close())

  const id = (name: string) => database.properties.find((p) => p.name === name)!.id
  const row = async (rowId: string) => (await t.query(database.id, { limit: 500 })).rows.find((r) => r.id === rowId)!

  it('keeps changes of 20 people to different properties of the same row', async () => {
    const rowId = await t.row(database.id, 'Row')
    await Promise.all(writers.map((w, i) => t.change(rowId, { set: { [id(`N${i}`)]: i + 1 } }, w)))
    const result = await row(rowId)
    for (let i = 0; i < 20; i++) expect(result.properties[id(`N${i}`)]).toBe(i + 1)
  })

  it('keeps additions of 20 people to the same multi-select and person list', async () => {
    const rowId = await t.row(database.id, 'Tags')
    await Promise.all(
      writers.map((w, i) => t.change(rowId, { add: { [id('Tags')]: [options[i]!.id], [id('People')]: [w.id] } }, w)),
    )
    const result = await row(rowId)
    expect([...(result.properties[id('Tags')] as string[])].sort()).toEqual(options.map((o) => o.id).sort())
    expect([...(result.properties[id('People')] as string[])].sort()).toEqual(writers.map((w) => w.id).sort())
    // Removing half while adding the other half again.
    await Promise.all(
      writers.map((w, i) =>
        t.change(
          rowId,
          i % 2 ? { remove: { [id('Tags')]: [options[i]!.id] } } : { add: { [id('Tags')]: [options[i]!.id] } },
          w,
        ),
      ),
    )
    const after = await row(rowId)
    expect([...(after.properties[id('Tags')] as string[])].sort()).toEqual(
      options
        .filter((_, i) => i % 2 === 0)
        .map((o) => o.id)
        .sort(),
    )
  })

  it('lets the last write win on one property and logs every one', async () => {
    const rowId = await t.row(database.id, 'Shared')
    await Promise.all(writers.map((w, i) => t.change(rowId, { set: { [id('Shared')]: `value ${i}` } }, w)))
    const log = await t.owner.ok('GET', `/pages/${rowId}/property-log?limit=200`)
    const entries = log.items.filter((item: { field: string }) => item.field === id('Shared'))
    expect(entries).toHaveLength(20)
    // The log is a chain: each old value is the new value of the change before it.
    const chain = [...entries].reverse()
    expect(chain[0].oldValue).toBeNull()
    for (let i = 1; i < chain.length; i++) expect(chain[i].oldValue).toBe(chain[i - 1].newValue)
    expect((await row(rowId)).properties[id('Shared')]).toBe(chain[chain.length - 1].newValue)
  })

  it('serialises simultaneous parent changes so that no loop arises', async () => {
    const parent = await t.property(database.id, {
      name: 'Parent',
      type: 'relation',
      config: { databaseId: database.id, role: 'parent', single: true },
      inverseName: 'Children',
    })
    const a = await t.row(database.id, 'A')
    const b = await t.row(database.id, 'B')
    const results = await Promise.all([
      t.owner.request('PATCH', `/pages/${a}/properties`, { set: { [parent.id]: [b] } }),
      t.owner.request('PATCH', `/pages/${b}/properties`, { set: { [parent.id]: [a] } }),
    ])
    expect(results.map((r) => r.status).sort()).toEqual([200, 400])
  })
})

type Writable<T> = { -readonly [K in keyof T]: T[K] }

describe('simultaneous changes of schemas and views', () => {
  let t: DbTest

  beforeAll(async () => {
    t = await dbTest()
  })
  afterAll(() => t.close())

  const reload = (id: string) => t.owner.ok<Database>('GET', `/databases/${id}`)
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const text = (name: string) => ({ name, type: 'text', config: {} })
  const positions = async (table: 'properties' | 'views', databaseId: string) =>
    (await t.app.ctx.db.selectFrom(table).select('position').where('database_id', '=', databaseId).execute()).map(
      (row) => row.position,
    )

  /** Holds the rows of some pages, as somebody changing them does, while `during` runs. */
  async function whileLocked(pageIds: string[], during: () => Promise<void>): Promise<void> {
    const other = await t.app.ctx.pool.connect()
    try {
      await other.query('begin')
      await other.query('select 1 from pages where id = any($1) order by id for no key update', [pageIds])
      await during()
      await other.query('commit')
    } finally {
      other.release()
    }
  }

  it('keeps names and positions of properties apart and shows all of them', async () => {
    const { id } = await t.database('New properties')
    const answers = await Promise.all(
      ['Same', 'Same', 'C', 'D', 'E', 'F'].map((name) =>
        t.owner.request('POST', `/databases/${id}/properties`, text(name)),
      ),
    )
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 200, 200, 200, 200, 409])
    const database = await reload(id)
    expect(new Set(await positions('properties', id)).size).toBe(5)
    expect(database.views[0]!.config.columns.map((column) => column.field)).toEqual([
      'title',
      ...database.properties.map((property) => property.id),
    ])
  })

  it('creates only one hierarchy of rows', async () => {
    const { id } = await t.database('Hierarchy')
    const create = (name: string) =>
      t.owner.request('POST', `/databases/${id}/properties`, {
        ...{ name, type: 'relation', inverseName: `Below ${name}` },
        config: { databaseId: id, single: true, role: 'parent' },
      })
    const answers = await Promise.all([create('One'), create('Two'), create('Three')])
    expect(answers.filter((answer) => answer.status === 200)).toHaveLength(1)
    const roles = (await reload(id)).properties.map(({ config }) => 'role' in config && config.role)
    expect(roles.filter((role) => role === 'parent')).toHaveLength(1)
  })

  it('creates relations in both directions between two databases at once', async () => {
    const [a, b] = [await t.database('One side'), await t.database('Other side')]
    const create = (from: Database, to: Database, name: string) =>
      t.property(from.id, { name, type: 'relation', config: { databaseId: to.id }, inverseName: `Back from ${name}` })
    await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? create(a, b, `R${i}`) : create(b, a, `R${i}`))))
    for (const { id } of [a, b]) {
      expect((await reload(id)).properties).toHaveLength(8)
      expect(new Set(await positions('properties', id)).size).toBe(8)
    }
  })

  it('orders properties and views that have equal positions', async () => {
    const { id } = await t.database('Equal', ['P', 'Q', 'R', 'S'].map(text))
    for (const name of ['Two', 'Three'])
      await t.owner.ok('POST', `/databases/${id}/views`, { name, type: 'table', config: {} })
    const equal = (table: 'properties' | 'views') =>
      t.app.ctx.db.updateTable(table).set({ position: 'a0' }).where('database_id', '=', id).execute()
    await equal('properties')
    await equal('views')

    const order = async () => (await reload(id)).properties.map((property) => property.id)
    for (const moving of await order())
      for (const after of [null, ...(await order()).filter((other) => other !== moving)]) {
        await equal('properties')
        const expected = (await order()).filter((other) => other !== moving)
        expected.splice(after === null ? 0 : expected.indexOf(after) + 1, 0, moving)
        await t.owner.ok('PATCH', `/databases/${id}/properties/${moving}`, { after })
        expect(await order()).toEqual(expected)
      }

    const views = (await reload(id)).views.map((view) => view.id)
    await t.owner.ok('PATCH', `/views/${views[2]}`, { after: views[0] })
    expect((await reload(id)).views.map((view) => view.id)).toEqual([views[0], views[2], views[1]])
  })

  it('keeps the changes of several people to different settings of a view', async () => {
    const { id, views, properties } = await t.database('Shared view', ['P', 'Q', 'R'].map(text))
    const [p, q, r] = properties.map((property) => property.id) as [string, string, string]
    const url = `/views/${views[0]!.id}`
    const patch = (body: object) => t.owner.ok('PATCH', url, body)
    for (let i = 0; i < 10; i++) {
      const direction = i % 2 ? 'asc' : 'desc'
      await Promise.all([
        patch({ config: { sorts: [{ field: p, direction }] } }),
        patch({ columns: [{ field: p, width: 300 + i }] }),
        patch({ columns: [{ field: q, width: 400 + i }] }),
        patch({ columns: [{ field: q, wrap: i % 2 === 0 }] }),
        patch({ columns: [{ field: r, shown: i % 2 === 0 }] }),
        patch({ groups: [{ key: `group ${i}`, hidden: true }] }),
        patch({ name: `Name ${i}` }),
      ])
      const view = (await reload(id)).views[0]!
      expect(view).toMatchObject({ name: `Name ${i}`, config: { sorts: [{ field: p, direction }] } })
      expect(view.config.columns).toEqual([
        { field: 'title', width: null, wrap: false, aggregate: null },
        { field: p, width: 300 + i, wrap: false, aggregate: null },
        { field: q, width: 400 + i, wrap: i % 2 === 0, aggregate: null },
        ...(i % 2 ? [] : [{ field: r, width: null, wrap: false, aggregate: null }]),
      ])
      expect([...view.config.hiddenGroups].sort()).toEqual(Array.from({ length: i + 1 }, (_, n) => `group ${n}`))
    }
  })

  it('adds new properties to a view that somebody changes meanwhile', async () => {
    const { id, views } = await t.database('Busy view')
    await Promise.all(
      Array.from({ length: 6 }, (_, i) => [
        t.property(id, text(`N${i}`)),
        t.owner.ok('PATCH', `/views/${views[0]!.id}`, { columns: [{ field: 'title', width: 200 + i }] }),
      ]).flat(),
    )
    expect((await reload(id)).views[0]!.config.columns).toHaveLength(7)
  })

  it('lets a bulk change with deletion and a move wait for each other only in one direction', async () => {
    const { id, properties } = await t.database('Bulk', [text('P')])
    const rows = [await t.row(id, 'A'), await t.row(id, 'B')].sort() as [string, string]
    const ctx = t.app.ctx as Writable<AppContext>
    const { transaction } = ctx
    // A deadlock ends one of the two transactions, and it is repeated: nobody but the clock would notice.
    let started = 0
    ctx.transaction = (actor, fn) =>
      transaction(actor, (tx) => {
        started++
        return fn(tx)
      })
    try {
      let requests: Promise<unknown>[] = []
      await whileLocked([rows[1]], async () => {
        // Changes the first row, then waits for the second one, which it wants to delete.
        const bulk = t.owner.ok('POST', `/databases/${id}/rows/bulk`, {
          rows: [
            { pageId: rows[0], change: { set: { [properties[0]!.id]: 'x' } } },
            { pageId: rows[1], change: { set: { [properties[0]!.id]: 'y' } }, delete: true },
          ],
        })
        await pause(300)
        const move = t.owner.ok('POST', `/pages/${rows[0]}/move`, { spaceId: t.spaceId, parentId: id, after: null })
        await pause(300)
        requests = [bulk, move]
      })
      await Promise.all(requests)
    } finally {
      ctx.transaction = transaction
    }
    expect(started).toBe(2)
    expect((await t.query(id)).rows.map((row) => row.id)).toEqual([rows[0]])
  })

  it('never leaves two links where the other side became single meanwhile', async () => {
    const [a, b] = [await t.database('Left'), await t.database('Right')]
    const relation = await t.property(a.id, {
      ...{ name: 'Right', type: 'relation', inverseName: 'Left' },
      config: { databaseId: b.id },
    })
    const inverse = (await reload(b.id)).properties.find((property: Property) => property.name === 'Left')!
    const target = await t.row(b.id, 'Target')
    await t.row(a.id, 'First', { [relation.id]: [target] })
    const second = await t.row(a.id, 'Second')
    let requests: Promise<unknown>[] = []
    await whileLocked([second], async () => {
      const link = t.change(second, { add: { [relation.id]: [target] } })
      await pause(300)
      const single = t.owner.ok('PATCH', `/databases/${b.id}/properties/${inverse.id}`, {
        definition: { type: 'relation', config: { ...inverse.config, single: true } },
        confirmLoss: true,
      })
      await pause(300)
      requests = [link, single]
    })
    await Promise.all(requests)
    const { rows } = await sql<{ n: number }>`select count(*)::int as n from relations
      where to_page = ${target}::uuid`.execute(t.app.ctx.db)
    expect(rows[0]!.n).toBe(1)
  })
})
