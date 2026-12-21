import type { Database, View } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type DbTest, dbTest, option } from './support.ts'

describe('summary, bulk changes, CSV and hostile input', () => {
  let t: DbTest
  let database: Database
  let editor: TestUser
  let hidden: string
  const id = (name: string) => database.properties.find((p) => p.name === name)!.id

  beforeAll(async () => {
    t = await dbTest()
    editor = await t.app.user('Editor')
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: editor.id, role: 'edit' })
      .execute()
    database = await t.database('Summary', [
      { name: 'Amount', type: 'number', config: {} },
      {
        name: 'Kind',
        type: 'select',
        config: { options: [option('Small', 'smal'), option('Big', 'bigg'), option('None', 'none')] },
      },
      { name: 'Tags', type: 'multi_select', config: { options: [option('X', 'tagx'), option('Y', 'tagy')] } },
      { name: 'Done', type: 'checkbox', config: {} },
      { name: 'Due', type: 'date', config: {} },
      { name: 'Note', type: 'text', config: {} },
    ])
    const rows: [string, number | null, string | null, string[], boolean, string | null][] = [
      ['a', 1, 'smal', ['tagx'], true, '2030-01-05'],
      ['b', 2, 'smal', ['tagx', 'tagy'], false, '2030-01-20'],
      ['c', 10, 'bigg', [], true, '2030-02-01'],
      ['d', null, null, ['tagy'], false, null],
    ]
    for (const [title, amount, kind, tags, done, due] of rows)
      await t.row(database.id, title, {
        [id('Amount')]: amount,
        [id('Kind')]: kind,
        [id('Tags')]: tags,
        [id('Done')]: done,
        [id('Due')]: due ? { start: due, end: null } : null,
      })
    // A row only the owner may see, with values that would change every number below.
    hidden = await t.row(database.id, 'secret', {
      [id('Amount')]: 1000,
      [id('Kind')]: 'bigg',
      [id('Tags')]: ['tagx'],
      [id('Done')]: true,
    })
    await t.owner.ok('PUT', `/pages/${hidden}/grants`, {
      grants: [{ subject: { kind: 'user', id: t.owner.id }, role: 'full' }],
    })
  })
  afterAll(() => t.close())

  async function view(config: object): Promise<View> {
    return t.owner.ok<View>('POST', `/databases/${database.id}/views`, { name: 'V', type: 'table', config })
  }
  const columns = () => [
    { field: id('Amount'), aggregate: 'sum' },
    { field: 'title', aggregate: 'count_unique' },
    { field: id('Done'), aggregate: 'percent_checked' },
    { field: id('Due'), aggregate: 'max' },
    { field: id('Tags'), aggregate: 'count_values' },
  ]

  it('sums up only the rows the reader may see, in totals, groups and aggregates', async () => {
    const v = await view({ groupBy: id('Kind'), columns: columns() })
    const summary = await t.summary(database.id, { viewId: v.id }, editor)
    expect(summary.total).toBe(4)
    expect(summary.aggregates).toEqual({
      [id('Amount')]: 13,
      title: 4,
      [id('Done')]: 50,
      [id('Due')]: '2030-02-01T00:00:00.000Z',
      [id('Tags')]: 4,
    })
    expect(summary.groups.map((g) => [g.key, g.count, g.aggregates[id('Amount')]])).toEqual([
      ['smal', 2, 3],
      ['bigg', 1, 10],
      ['none', 0, null],
      [null, 1, 0],
    ])
    const owner = await t.summary(database.id, { viewId: v.id })
    expect(owner.total).toBe(5)
    expect(owner.aggregates[id('Amount')]).toBe(1013)
    const rows = await t.query(database.id, { limit: 500 }, editor)
    expect(rows.total).toBe(4)
    expect(rows.rows.map((r) => r.id)).not.toContain(hidden)
  })

  it('groups by multi-select, by month and in a chosen order, and filters one group', async () => {
    const tags = await t.summary(
      database.id,
      { viewId: (await view({ groupBy: id('Tags'), hideEmptyGroups: true })).id },
      editor,
    )
    expect(tags.groups.map((g) => [g.key, g.count])).toEqual([
      ['tagx', 2],
      ['tagy', 2],
      [null, 1],
    ])
    const months = await t.summary(
      database.id,
      {
        viewId: (await view({ groupBy: id('Due'), groupMode: 'month', groupOrder: ['2030-02-01'] })).id,
      },
      editor,
    )
    expect(months.groups.map((g) => [g.key, g.count])).toEqual([
      ['2030-02-01', 1],
      ['2030-01-01', 2],
      [null, 1],
    ])
    const january = await t.query(
      database.id,
      { group: { field: id('Due'), mode: 'month', key: '2030-01-01' } },
      editor,
    )
    expect(january.rows.map((r) => r.title).sort()).toEqual(['a', 'b'])
    const empty = await t.query(database.id, { group: { field: id('Kind'), key: null } }, editor)
    expect(empty.rows.map((r) => r.title)).toEqual(['d'])
  })

  it('changes and deletes rows in bulk, all or nothing', async () => {
    const rows = await t.all(database.id, {}, editor)
    const [first, second] = rows
    const failing = await editor.request('POST', `/databases/${database.id}/rows/bulk`, {
      rows: [
        { pageId: first!.id, change: { set: { [id('Note')]: 'bulk' } } },
        { pageId: second!.id, change: { set: { [id('Amount')]: 'not a number' } } },
      ],
    })
    expect(failing.status).toBe(400)
    expect(failing.body.error.details.pageId).toBe(second!.id)
    expect((await t.all(database.id, {}, editor)).find((r) => r.id === first!.id)!.properties[id('Note')]).toBeNull()
    const hiddenRow = await editor.request('POST', `/databases/${database.id}/rows/bulk`, {
      rows: [{ pageId: hidden, change: { set: { [id('Note')]: 'x' } } }],
    })
    expect(hiddenRow.status).toBe(404)
    const extra = await t.row(database.id, 'to delete')
    const done = await editor.ok('POST', `/databases/${database.id}/rows/bulk`, {
      rows: [
        { pageId: first!.id, change: { set: { [id('Note')]: 'bulk' } } },
        { pageId: extra, delete: true },
      ],
    })
    expect(done).toEqual({ changed: 1, deleted: 1 })
    expect((await t.all(database.id, {}, editor)).map((r) => r.id)).not.toContain(extra)
    const tooMany = await editor.request('POST', `/databases/${database.id}/rows/bulk`, {
      rows: Array.from({ length: 1001 }, () => ({ pageId: first!.id })),
    })
    expect(tooMany.status).toBe(400)
  })

  it('exports CSV without formulas and without hidden rows', async () => {
    const row = await t.row(database.id, '=HYPERLINK("http://example.com","x")', {
      [id('Note')]: '+1+1',
      [id('Amount')]: -5,
    })
    const reply = await t.app.http.inject({
      method: 'GET',
      url: `/api/v1/databases/${database.id}/export.csv`,
      headers: { cookie: editor.cookie },
    })
    expect(reply.statusCode).toBe(200)
    expect(reply.headers['content-type']).toContain('text/csv')
    const text = reply.body.replace(/^﻿/, '')
    expect(text).toContain(`"'=HYPERLINK(""http://example.com"",""x"")"`)
    expect(text).toContain("'+1+1")
    expect(text).toContain(',-5,')
    expect(text).not.toContain('secret')
    expect(text.split('\r\n')[0]).toBe('Title,Amount,Kind,Tags,Done,Due,Note')
    await t.owner.ok('POST', '/pages', { spaceId: t.spaceId, parentId: null, title: 'x' })
    void row
  })

  it('imports CSV: maps columns by name, creates missing properties and options, reports per row', async () => {
    const csv = [
      'Title;Amount;Kind;New column;Done;Due;Tags',
      'Imported 1;1.234,5;Small;hello;ja;31.01.2030;X, Z',
      '"Imported; 2";many;Huge;"multi',
      'line";no;someday;',
    ].join('\r\n')
    const reply = await t.app.http.inject({
      method: 'POST',
      url: `/api/v1/databases/${database.id}/import`,
      headers: { cookie: editor.cookie, 'x-csrf-token': editor.csrfToken, 'content-type': 'text/csv' },
      payload: csv,
    })
    expect(reply.statusCode).toBe(200)
    const result = reply.json()
    expect(result.created).toBe(2)
    expect(result.createdProperties.map((p: { name: string }) => p.name)).toEqual(['New column'])
    expect(result.rows[0].problems).toEqual([])
    expect(result.rows[1].problems.map((p: { column: string }) => p.column).sort()).toEqual(['Amount', 'Due'])
    const after = await t.owner.ok<Database>('GET', `/databases/${database.id}`)
    const kind = after.properties.find((p) => p.name === 'Kind')!
    expect(kind.type === 'select' && kind.config.options.map((o) => o.name)).toEqual(['Small', 'Big', 'None', 'Huge'])
    const rows = await t.all(database.id, { search: 'Imported' })
    const one = rows.find((r) => r.title === 'Imported 1')!
    expect(one.properties[id('Amount')]).toBe(1234.5)
    expect(one.properties[id('Kind')]).toBe('smal')
    expect(one.properties[id('Done')]).toBe(true)
    expect(one.properties[id('Due')]).toEqual({ start: '2030-01-31', end: null })
    expect((one.properties[id('Tags')] as string[])[0]).toBe('tagx')
    const two = rows.find((r) => r.title === 'Imported; 2')!
    const newColumn = after.properties.find((p) => p.name === 'New column')!.id
    expect(two.properties[newColumn]).toBe('multi\nline')
    const reader = await t.app.user('Reader')
    const refused = await t.app.http.inject({
      method: 'POST',
      url: `/api/v1/databases/${database.id}/import`,
      headers: { cookie: reader.cookie, 'x-csrf-token': reader.csrfToken, 'content-type': 'text/csv' },
      payload: csv,
    })
    expect(refused.statusCode).toBe(404)
  })

  it('treats hostile text as data everywhere', async () => {
    const evil = `x'); drop table pages; --`
    const prop = await t.property(database.id, {
      name: evil,
      type: 'select',
      config: { options: [option(`"${evil}`, 'evil')] },
    })
    const rowId = await t.row(database.id, evil, { [prop.id]: 'evil', [id('Note')]: evil })
    const search = await t.query(database.id, { search: evil })
    expect(search.rows.map((r) => r.id)).toEqual([rowId])
    const filter = await t.query(database.id, {
      filter: { kind: 'condition', field: id('Note'), operator: 'starts_with', value: "x'); drop" },
    })
    expect(filter.rows.map((r) => r.id)).toEqual([rowId])
    for (const body of [
      { filter: { kind: 'condition', field: `title' or 1=1 --`, operator: 'equals', value: 'x' } },
      { group: { field: `${id('Kind')}"`, key: 'x' } },
      { timeZone: `UTC'; drop table pages; --` },
      { sorts: [{ field: 'title', direction: 'asc; drop table pages' }] },
      { group: { field: id('Kind'), key: evil } },
    ]) {
      const reply = await t.owner.request('POST', `/databases/${database.id}/query`, body)
      expect([200, 400]).toContain(reply.status)
    }
    expect(
      (await t.owner.request('PATCH', `/databases/${database.id}/properties/x' or '1`, { name: 'y' })).status,
    ).toBe(400)
    const view = await t.owner.ok('POST', `/databases/${database.id}/views`, { name: evil, type: 'table' })
    expect(view.name).toBe(evil)
    const csv = `Title,${evil}\r\n=cmd|' /C calc'!A0,${evil}\r\n`
    const reply = await t.app.http.inject({
      method: 'POST',
      url: `/api/v1/databases/${database.id}/import`,
      headers: { cookie: t.owner.cookie, 'x-csrf-token': t.owner.csrfToken, 'content-type': 'text/csv' },
      payload: csv,
    })
    expect(reply.statusCode).toBe(200)
    const { count } = await t.app.ctx.db
      .selectFrom('pages')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirstOrThrow()
    expect(Number(count)).toBeGreaterThan(5)
  })

  it('shows the group of the rows without a value only while it holds rows', async () => {
    const board = await t.database('Board', [
      { name: 'Kind', type: 'select', config: { options: [option('Small', 'smal'), option('Big', 'bigg')] } },
    ])
    const kind = board.properties.find((p) => p.name === 'Kind')!.id
    const v = await t.owner.ok<View>('POST', `/databases/${board.id}/views`, {
      name: 'Board',
      type: 'board',
      config: { groupBy: kind },
    })
    const groups = async () => (await t.summary(board.id, { viewId: v.id })).groups.map((g) => [g.key, g.count])
    await t.row(board.id, 'a', { [kind]: 'smal' })
    // An option without rows keeps its column, so that cards can be moved there. "No value" is no option.
    expect(await groups()).toEqual([
      ['smal', 1],
      ['bigg', 0],
    ])
    await t.row(board.id, 'b', { [kind]: null })
    expect(await groups()).toEqual([
      ['smal', 1],
      ['bigg', 0],
      [null, 1],
    ])
  })
})
