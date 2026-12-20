import type { Database, View } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type DbTest, dbTest, option } from './support.ts'

describe('views and settings', () => {
  let t: DbTest
  let database: Database
  let reader: TestUser

  beforeAll(async () => {
    t = await dbTest()
    reader = await t.app.user('Reader')
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: reader.id, role: 'view' })
      .execute()
    database = await t.database('Views', [
      { name: 'Number', type: 'number', config: { format: 'euro', decimals: 2 } },
      {
        name: 'Status',
        type: 'status',
        config: {
          options: [option('Open', 'open1', { group: 'todo' }), option('Done', 'done1', { group: 'done' })],
          defaultOptionId: 'done1',
        },
      },
    ])
  })
  afterAll(() => t.close())

  const prop = (name: string) => database.properties.find((p) => p.name === name)!

  it('creates a table view with every property for a new database', () => {
    expect(database.views).toHaveLength(1)
    expect(database.views[0]!.config.columns.map((c) => c.field)).toEqual([
      'title',
      prop('Number').id,
      prop('Status').id,
    ])
  })

  it('picks the columns of a new view by its kind and adds new properties to the tables', async () => {
    const db = await t.database('Columns', [
      { name: 'Notes', type: 'text', config: {} },
      { name: 'Created', type: 'created_time', config: {} },
      { name: 'Owner', type: 'person', config: {} },
      { name: 'Estimate', type: 'number', config: { format: 'integer', decimals: null } },
      { name: 'Due', type: 'date', config: {} },
      {
        name: 'Stage',
        type: 'status',
        config: { options: [option('Open', 'open2', { group: 'todo' })], defaultOptionId: 'open2' },
      },
      { name: 'Kind', type: 'select', config: { options: [] } },
    ])
    const id = (name: string) => db.properties.find((p) => p.name === name)!.id
    const fields = (view: View) => view.config.columns.map((c) => c.field)
    // The system value (created time) stays hidden; everything else shows, in the order of the database.
    const tableAll = ['title', id('Notes'), id('Owner'), id('Estimate'), id('Due'), id('Stage'), id('Kind')]
    expect(fields(db.views[0]!)).toEqual(tableAll)

    const create = (type: View['type'], config: Record<string, unknown> = {}) =>
      t.owner.ok<View>('POST', `/databases/${db.id}/views`, { name: type, type, config })
    const table = await create('table')
    expect(fields(table)).toEqual(tableAll)
    // Cards: the title and three useful properties; the board's grouping is in the column headings already.
    const board = await create('board', { groupBy: id('Stage') })
    expect(fields(board)).toEqual(['title', id('Kind'), id('Owner'), id('Due')])
    const gallery = await create('gallery')
    expect(fields(gallery)).toEqual(['title', id('Stage'), id('Kind'), id('Owner')])
    const list = await create('list')
    expect(fields(list)).toEqual(['title'])
    // Columns that are asked for win.
    const chosen = await create('table', { columns: [{ field: 'title', width: null, wrap: false, aggregate: null }] })
    expect(fields(chosen)).toEqual(['title'])

    const added = await t.property(db.id, { name: 'Later', type: 'text', config: {} })
    await t.property(db.id, { name: 'Edited', type: 'edited_time', config: {} })
    const views = await t.owner.ok<View[]>('GET', `/databases/${db.id}/views`)
    const after = (viewId: string) => fields(views.find((v) => v.id === viewId)!)
    expect(after(db.views[0]!.id)).toEqual([...tableAll, added.id])
    expect(after(table.id)).toEqual([...tableAll, added.id])
    expect(after(chosen.id)).toEqual(['title', added.id])
    expect(after(board.id)).toEqual(fields(board))
    expect(after(list.id)).toEqual(['title'])
  })

  it('changes one setting of a view and keeps all others', async () => {
    const number = prop('Number').id
    const view = await t.owner.ok<View>('POST', `/databases/${database.id}/views`, {
      name: 'Board',
      type: 'board',
      config: {
        filter: { kind: 'condition', field: number, operator: 'greater', value: 1 },
        sorts: [{ field: number, direction: 'desc' }],
        groupBy: prop('Status').id,
        groupMode: 'group',
        hideEmptyGroups: true,
        cardSize: 'large',
        nested: true,
        columns: [{ field: 'title', width: 200, wrap: true, aggregate: 'count' }],
      },
    })
    const changed = await t.owner.ok<View>('PATCH', `/views/${view.id}`, { config: { cardSize: 'small' } })
    expect(changed.config).toEqual({ ...view.config, cardSize: 'small' })
    const renamed = await t.owner.ok<View>('PATCH', `/views/${view.id}`, { name: 'Renamed' })
    expect(renamed.config).toEqual(changed.config)
    const listed = await t.owner.ok<View[]>('GET', `/databases/${database.id}/views`)
    expect(listed.find((v) => v.id === view.id)!.config).toEqual(changed.config)
  })

  it('changes one setting of a property and keeps the others', async () => {
    const number = prop('Number')
    const changed = await t.owner.ok('PATCH', `/databases/${database.id}/properties/${number.id}`, {
      definition: { type: 'number', config: { decimals: 0 } },
    })
    expect(changed.config).toEqual({ format: 'euro', decimals: 0 })
    const status = prop('Status')
    const renamed = await t.owner.ok('PATCH', `/databases/${database.id}/properties/${status.id}`, {
      definition: {
        type: 'status',
        config: {
          options: [...(status.config as { options: unknown[] }).options, option('Later', 'late1', { group: 'todo' })],
        },
      },
    })
    expect(renamed.config.defaultOptionId).toBe('done1')
    expect(renamed.config.options).toHaveLength(3)
  })

  it('orders views, refuses deleting the last one, and needs edit', async () => {
    const all = await t.owner.ok<View[]>('GET', `/databases/${database.id}/views`)
    const last = all[all.length - 1]!
    await t.owner.ok('PATCH', `/views/${last.id}`, { after: null })
    const reordered = await t.owner.ok<View[]>('GET', `/databases/${database.id}/views`)
    expect(reordered[0]!.id).toBe(last.id)
    expect((await reader.request('PATCH', `/views/${last.id}`, { name: 'x' })).status).toBe(403)
    expect((await reader.request('POST', `/databases/${database.id}/views`, { name: 'x', type: 'table' })).status).toBe(
      403,
    )
    const stranger = await t.app.user('Stranger')
    expect((await stranger.request('DELETE', `/views/${last.id}`)).status).toBe(404)
    for (const view of reordered.slice(1)) await t.owner.ok('DELETE', `/views/${view.id}`)
    const reply = await t.owner.request('DELETE', `/views/${last.id}`)
    expect(reply.status).toBe(409)
  })

  it('refuses unknown options in a filter, but keeps a view usable whose option was deleted', async () => {
    const colours = [option('Red', 'red1'), option('Blue', 'blu1')]
    const { id } = await t.property(database.id, { name: 'Colour', type: 'select', config: { options: colours } })
    const blue = await t.row(database.id, 'Blue row', { [id]: 'blu1' })
    const filter = (value: string[]) => ({ kind: 'condition' as const, field: id, operator: 'any_of' as const, value })
    const query = (body: object) => t.owner.request('POST', `/databases/${database.id}/query`, body)
    const byName = await query({ filter: filter(['Blue']) })
    expect(byName.status).toBe(400)
    expect(byName.body.error.message).toBe('Colour: "Blue" is no option id. Options: Red (red1), Blue (blu1).')
    expect((await query({ extraFilter: filter(['Blue']) })).status).toBe(400)
    const written = await t.owner.request('PATCH', `/pages/${blue}/properties`, { set: { [id]: 'Green' } })
    expect(written.body.error.message).toContain('Options: Red (red1), Blue (blu1)')

    const view = await t.owner.ok<View>('POST', `/databases/${database.id}/views`, {
      name: 'Colours',
      type: 'table',
      config: { filter: filter(['red1', 'blu1']) },
    })
    await t.owner.ok('PATCH', `/databases/${database.id}/properties/${id}`, {
      definition: { type: 'select', config: { options: colours.slice(1) } },
      confirmLoss: true,
    })
    expect((await t.query(database.id, { viewId: view.id })).rows.map((row) => row.id)).toEqual([blue])
    // A person changes another part of the filter in the app, which sends all of it.
    const draft = { kind: 'and' as const, items: [filter(['red1', 'blu1'])] }
    expect((await t.query(database.id, { viewId: view.id, filter: draft })).rows).toHaveLength(1)
    await t.owner.ok('PATCH', `/views/${view.id}`, { config: { filter: draft } })
    await t.owner.ok('DELETE', `/views/${view.id}`)
    await t.owner.ok('DELETE', `/databases/${database.id}/properties/${id}`)
    await t.owner.ok('DELETE', `/pages/${blue}`)
  })

  it('changes single columns and groups, and keeps the others', async () => {
    const [number, status] = [prop('Number').id, prop('Status').id]
    const view = await t.owner.ok<View>('POST', `/databases/${database.id}/views`, {
      name: 'Columns',
      type: 'table',
      config: { columns: [{ field: 'title', width: 300 }, { field: number }], hiddenGroups: ['done1'] },
    })
    const patch = (body: object, as = t.owner) => as.request('PATCH', `/views/${view.id}`, body)
    const changed = await patch({
      columns: [
        { field: status, shown: true, after: 'title' },
        { field: number, aggregate: 'sum' },
      ],
      groups: [
        { key: 'open1', hidden: true },
        { key: 'done1', hidden: false },
      ],
    })
    expect(changed.body.config.columns).toEqual([
      { field: 'title', width: 300, wrap: false, aggregate: null },
      { field: status, width: null, wrap: false, aggregate: null },
      { field: number, width: null, wrap: false, aggregate: 'sum' },
    ])
    expect(changed.body.config.hiddenGroups).toEqual(['open1'])

    expect((await patch({ columns: [{ field: 'zzzz9999', shown: true }] })).status).toBe(400)
    expect((await patch({ columns: [{ field: number, width: -1 }] })).status).toBe(400)
    expect((await patch({ columns: [{ field: number, width: 100 }] }, reader)).status).toBe(403)
    // Settings of a column that somebody else has hidden or deleted meanwhile are no mistake.
    expect((await patch({ columns: [{ field: 'zzzz9999', width: 100 }] })).body.config).toEqual(changed.body.config)
    const full = { groups: Array.from({ length: 1000 }, (_, i) => ({ key: `g${i}`, hidden: true })) }
    expect((await patch(full)).status).toBe(400)
    await t.owner.ok('DELETE', `/views/${view.id}`)
  })

  it('keeps a table with as many columns as it can have when a property is added', async () => {
    const properties = Array.from({ length: 199 }, (_, i) => ({ name: `C${i}`, type: 'number', config: {} }))
    const full = await t.database('Wide', properties)
    await t.owner.ok('PATCH', `/views/${full.views[0]!.id}`, {
      config: { sorts: [{ field: 'title', direction: 'desc' }] },
    })
    await t.property(full.id, { name: 'One more', type: 'number', config: {} })
    const { config } = (await t.owner.ok<Database>('GET', `/databases/${full.id}`)).views[0]!
    expect(config.columns).toHaveLength(200)
    expect(config.sorts).toEqual([{ field: 'title', direction: 'desc' }])
  })

  it('ignores references to deleted properties in saved views and works again after a restore', async () => {
    const extra = await t.property(database.id, { name: 'Gone', type: 'number', config: {} })
    const row = await t.row(database.id, 'Row', { [extra.id]: 5 })
    const view = await t.owner.ok<View>('POST', `/databases/${database.id}/views`, {
      name: 'Uses gone',
      type: 'table',
      config: {
        filter: { kind: 'condition', field: extra.id, operator: 'equals', value: 4 },
        sorts: [{ field: extra.id, direction: 'asc' }],
        groupBy: extra.id,
        columns: [{ field: extra.id, aggregate: 'sum' }],
      },
    })
    expect((await t.query(database.id, { viewId: view.id })).rows).toHaveLength(0)
    await t.owner.ok('DELETE', `/databases/${database.id}/properties/${extra.id}`)
    const result = await t.query(database.id, { viewId: view.id })
    expect(result.rows.map((r) => r.id)).toEqual([row])
    expect(result.rows[0]!.properties[extra.id]).toBeUndefined()
    const summary = await t.summary(database.id, { viewId: view.id })
    expect(summary.groups).toEqual([])
    const deleted = await t.owner.ok('GET', `/databases/${database.id}/deleted-properties`)
    expect(deleted.map((p: { id: string }) => p.id)).toContain(extra.id)
    await t.owner.ok('POST', `/databases/${database.id}/properties/${extra.id}/restore`)
    expect((await t.query(database.id, { viewId: view.id })).rows).toHaveLength(0)
    // A new reference must exist.
    const bad = await t.owner.request('POST', `/databases/${database.id}/views`, {
      name: 'Bad',
      type: 'table',
      config: { sorts: [{ field: 'zzzz9999', direction: 'asc' }] },
    })
    expect(bad.status).toBe(400)
  })
})
