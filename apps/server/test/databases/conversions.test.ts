import type { Database, Property, Row } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseDate, parseNumber } from '../../src/databases/parse.ts'
import { type DbTest, dbTest, option } from './support.ts'

describe('reading typed text', () => {
  it.each([
    ['1,5', 1.5],
    ['1.5', 1.5],
    ['1.234,56', 1234.56],
    ['1,234.56', 1234.56],
    ['1.234.567', 1234567],
    ['1,234,567', 1234567],
    ['-3', -3],
    ['12 %', 12],
    ['€ 1.000,50', 1000.5],
    ["1'000", 1000],
    ['1e3', 1000],
    ['abc', null],
    ['1,2,3', null],
    ['', null],
  ])('number %s', (text, expected) => expect(parseNumber(text)).toBe(expected))

  it.each([
    ['2030-01-31', '2030-01-31'],
    ['31.01.2030', '2030-01-31'],
    ['31.1.30', '2030-01-31'],
    ['1/31/2030', '2030-01-31'],
    ['31/1/2030', '2030-01-31'],
    ['31 January 2030', '2030-01-31'],
    ['31. März 2030', '2030-03-31'],
    ['March 31, 2030', '2030-03-31'],
    ['31.01.2030 14:30', '2030-01-31T14:30:00Z'],
    ['2030-01-31T14:30+01:00', '2030-01-31T14:30+01:00'],
    ['30.02.2030', null],
    ['tomorrow', null],
  ])('date %s', (text, expected) => expect(parseDate(text)?.value.start ?? null).toBe(expected))

  it('reads ranges', () => {
    expect(parseDate('01.01.2030 → 05.01.2030')?.value).toEqual({ start: '2030-01-01', end: '2030-01-05' })
    expect(parseDate('2030-01-05 - 2030-01-01')).toBeNull()
  })
})

describe('changing property types', () => {
  let t: DbTest
  let database: Database

  beforeAll(async () => {
    t = await dbTest()
    database = await t.database('Convert')
  })
  afterAll(() => t.close())

  async function withValues(type: string, config: object, values: unknown[]) {
    const prop = await t.property(database.id, { name: `P${Math.random()}`, type, config })
    const rows: string[] = []
    for (const value of values)
      rows.push(await t.row(database.id, String(value), value === undefined ? {} : { [prop.id]: value }))
    return { prop, rows }
  }
  const valuesOf = async (propId: string, rows: string[]) => {
    const all = await t.all(database.id)
    return rows.map((id) => all.find((row: Row) => row.id === id)!.properties[propId])
  }
  const change = (prop: Property, definition: object, confirmLoss = false) =>
    t.owner.request('PATCH', `/databases/${database.id}/properties/${prop.id}`, { definition, confirmLoss })

  it('text to number with German and English formats, with a preview and confirmation for losses', async () => {
    const { prop, rows } = await withValues('text', {}, ['1,5', '1.234,5', '2,000.25', 'many', null])
    const preview = await t.owner.ok('POST', `/databases/${database.id}/properties/${prop.id}/preview`, {
      definition: { type: 'number', config: {} },
    })
    expect(preview).toMatchObject({ converted: 3, lost: 1, examples: [{ value: 'many', pageId: rows[3] }] })
    const refused = await change(prop, { type: 'number', config: {} })
    expect(refused.status).toBe(409)
    expect(refused.body.error.details.lost).toBe(1)
    expect(await valuesOf(prop.id, rows)).toEqual(['1,5', '1.234,5', '2,000.25', 'many', null])
    expect((await change(prop, { type: 'number', config: {} }, true)).status).toBe(200)
    expect(await valuesOf(prop.id, rows)).toEqual([1.5, 1234.5, 2000.25, null, null])
    const log = await t.owner.ok('GET', `/pages/${rows[3]}/property-log`)
    expect(log.items[0]).toMatchObject({ field: prop.id, oldValue: 'many', newValue: null })
  })

  it('text to select creates options; select to multi-select keeps them; back to text', async () => {
    const { prop, rows } = await withValues('text', {}, ['Red', 'blue', 'red', null])
    const res = await change(prop, { type: 'select', config: {} })
    expect(res.status).toBe(200)
    const options = res.body.config.options as { id: string; name: string }[]
    expect(options.map((o) => o.name)).toEqual(['Red', 'blue'])
    const [a, b, c] = await valuesOf(prop.id, rows)
    expect(a).toBe(c)
    expect(a).not.toBe(b)
    const multi = await change(prop, { type: 'multi_select', config: {} })
    expect(multi.body.config.options).toEqual(options)
    expect(await valuesOf(prop.id, rows)).toEqual([[a], [b], [a], null])
    expect((await change(prop, { type: 'text', config: {} })).status).toBe(200)
    expect(await valuesOf(prop.id, rows)).toEqual(['Red', 'blue', 'Red', null])
  })

  it('multi-select to select loses the extra values', async () => {
    const opts = [option('A', 'opta'), option('B', 'optb')]
    const { prop, rows } = await withValues('multi_select', { options: opts }, [['opta', 'optb'], ['optb']])
    expect((await change(prop, { type: 'select', config: { options: opts } })).status).toBe(409)
    await change(prop, { type: 'select', config: { options: opts } }, true)
    expect(await valuesOf(prop.id, rows)).toEqual(['opta', 'optb'])
  })

  it('status and select convert both ways, keeping options', async () => {
    const opts = [option('Open', 'open1', { group: 'todo' }), option('Done', 'done1', { group: 'done' })]
    const { prop, rows } = await withValues('status', { options: opts }, ['done1', 'open1'])
    const select = await change(prop, { type: 'select', config: {} })
    expect(select.body.config.options.map((o: { id: string }) => o.id)).toEqual(['open1', 'done1'])
    expect(await valuesOf(prop.id, rows)).toEqual(['done1', 'open1'])
    const status = await change(prop, {
      type: 'status',
      config: { options: [option('Later', 'late1', { group: 'todo' })] },
    })
    expect(status.status).toBe(200)
    expect(await valuesOf(prop.id, rows)).toEqual(['done1', 'open1'])
  })

  it('removing an option in use clears its values with a log entry, or refuses without confirmation', async () => {
    const opts = [option('A', 'opta'), option('B', 'optb')]
    const { prop, rows } = await withValues('select', { options: opts }, ['opta', 'optb'])
    const res = await change(prop, { type: 'select', config: { options: [opts[0]] } })
    expect(res.status).toBe(409)
    await change(prop, { type: 'select', config: { options: [opts[0]] } }, true)
    expect(await valuesOf(prop.id, rows)).toEqual(['opta', null])
    const log = await t.owner.ok('GET', `/pages/${rows[1]}/property-log`)
    expect(log.items[0]).toMatchObject({ oldValue: 'optb', newValue: null })
  })

  it('refuses settings that were worked out from an old state, so that an option somebody added stays', async () => {
    const db = await t.database('Simultaneous', [
      { name: 'Kind', type: 'select', config: { options: [option('One', 'one11')] } },
    ])
    const prop = db.properties[0]!
    const path = `/databases/${db.id}/properties/${prop.id}`
    const select = (...options: unknown[]) => ({ type: 'select', config: { options } })
    const before = select(option('One', 'one11'))
    await t.owner.ok('PATCH', path, { definition: select(option('One', 'one11'), option('Two', 'two22')), before })
    const refused = await t.owner.request('PATCH', path, {
      name: 'Category',
      definition: select(option('One', 'one11'), option('Three', 'three3')),
      before,
    })
    expect(refused.status).toBe(409)
    expect(refused.body.error.details).toEqual({ changedSince: ['config'] })
    const now = (await t.owner.ok<Database>('GET', `/databases/${db.id}`)).properties[0]!
    expect(now).toMatchObject({ name: 'Kind', config: { options: [{ id: 'one11' }, { id: 'two22' }] } })
  })

  it('text to date, checkbox, url, email and person; everything to text', async () => {
    const date = await withValues('text', {}, ['31.01.2030', 'January 5, 2031', 'soon'])
    await change(date.prop, { type: 'date', config: {} }, true)
    expect(await valuesOf(date.prop.id, date.rows)).toEqual([
      { start: '2030-01-31', end: null },
      { start: '2031-01-05', end: null },
      null,
    ])
    await change(date.prop, { type: 'text', config: {} })
    expect(await valuesOf(date.prop.id, date.rows)).toEqual(['2030-01-31', '2031-01-05', null])

    const check = await withValues('text', {}, ['ja', 'no', 'x', 'maybe'])
    await change(check.prop, { type: 'checkbox', config: {} }, true)
    expect(await valuesOf(check.prop.id, check.rows)).toEqual([true, false, true, false])

    const url = await withValues('text', {}, ['example.com/a', 'javascript:alert(1)'])
    await change(url.prop, { type: 'url', config: {} }, true)
    expect(await valuesOf(url.prop.id, url.rows)).toEqual(['https://example.com/a', null])

    const person = await withValues('text', {}, ['Owner', 'owner@example.com', 'Nobody'])
    await change(person.prop, { type: 'person', config: {} }, true)
    expect(await valuesOf(person.prop.id, person.rows)).toEqual([[t.owner.id], [t.owner.id], null])
    await change(person.prop, { type: 'text', config: {} })
    expect(await valuesOf(person.prop.id, person.rows)).toEqual(['Owner', 'Owner', null])

    const number = await withValues('number', {}, [0, 2.5])
    await change(number.prop, { type: 'checkbox', config: {} })
    expect(await valuesOf(number.prop.id, number.rows)).toEqual([false, true])
  })

  it('date settings: dropping the time or the end is a loss', async () => {
    const { prop, rows } = await withValues('date', { withTime: true, withEnd: true }, [
      { start: '2030-01-01T10:00:00Z', end: null },
      { start: '2030-01-01', end: '2030-01-03' },
      { start: '2030-01-01', end: null },
    ])
    const preview = await t.owner.ok('POST', `/databases/${database.id}/properties/${prop.id}/preview`, {
      definition: { type: 'date', config: { withTime: false, withEnd: false } },
    })
    expect(preview.lost).toBe(2)
    await change(prop, { type: 'date', config: { withTime: false, withEnd: false } }, true)
    expect(await valuesOf(prop.id, rows)).toEqual([
      { start: '2030-01-01', end: null },
      { start: '2030-01-01', end: null },
      { start: '2030-01-01', end: null },
    ])
  })

  it('text to relation by title, and relation back to text', async () => {
    const targets = await t.database('Targets')
    const one = await t.row(targets.id, 'One')
    const two = await t.row(targets.id, 'Two')
    const { prop, rows } = await withValues('text', {}, ['One, two', 'Three'])
    await change(prop, { type: 'relation', config: { databaseId: targets.id } }, true)
    expect(await valuesOf(prop.id, rows)).toEqual([[one, two], []])
    await change(prop, { type: 'text', config: {} })
    expect(await valuesOf(prop.id, rows)).toEqual(['One, Two', null])
  })

  it('computed values become stored ones', async () => {
    const created = await t.property(database.id, { name: 'Number id', type: 'unique_id', config: {} })
    const row = await t.row(database.id, 'Numbered')
    const before = (await valuesOf(created.id, [row]))[0]
    await change(created, { type: 'number', config: {} })
    expect((await valuesOf(created.id, [row]))[0]).toBe(before)
  })

  it('counts only rows the actor may see in the preview, but logs every loss', async () => {
    const { prop, rows } = await withValues('text', {}, ['visible loss', 'hidden loss'])
    await t.owner.ok('PUT', `/pages/${rows[1]}/grants`, {
      grants: [{ subject: { kind: 'user', id: t.owner.id }, role: 'full' }],
    })
    const editor = await t.app.user('Editor')
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: editor.id, role: 'edit' })
      .execute()
    const preview = await editor.ok('POST', `/databases/${database.id}/properties/${prop.id}/preview`, {
      definition: { type: 'number', config: {} },
    })
    expect(preview.examples.map((e: { pageId: string }) => e.pageId)).not.toContain(rows[1])
    expect(preview.lost).toBe(1)
    await editor.ok('PATCH', `/databases/${database.id}/properties/${prop.id}`, {
      definition: { type: 'number', config: {} },
      confirmLoss: true,
    })
    const log = await t.owner.ok('GET', `/pages/${rows[1]}/property-log`)
    expect(log.items[0]).toMatchObject({ oldValue: 'hidden loss', newValue: null })
  })

  it('refuses converting one side of a two-way relation', async () => {
    const targets = await t.database('Two way')
    const rel = await t.property(database.id, {
      name: 'Two way',
      type: 'relation',
      config: { databaseId: targets.id },
      inverseName: 'Back',
    })
    expect((await change(rel, { type: 'text', config: {} }, true)).status).toBe(400)
    const single = await change(
      rel,
      {
        type: 'relation',
        config: { databaseId: targets.id, inverseId: (rel.config as { inverseId: string }).inverseId, single: true },
      },
      true,
    )
    expect(single.status).toBe(200)
  })
})
