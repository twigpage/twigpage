import type { Database, FilterOperator, PropertyLogEntry, View } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { ids, type McpTestClient, mcpClient } from './client.ts'

/** Agents write names. Each of them must find the right rows, or the answer says what would be right. */

let app: TestApp
let owner: TestUser
let mcp: McpTestClient
let spaceId: string
let projects: Database
let tasks: Database
const rows: Record<string, string> = {}

const create = async (args: Record<string, unknown>) => ids(await mcp.ok('create_page', args))[0]!

beforeAll(async () => {
  app = await createTestApp({ listen: true })
  owner = await app.user('Olivia Owner')
  const other = await app.user('Paul Person')
  spaceId = await app.space({ [owner.id]: 'full', [other.id]: 'view' })
  mcp = await mcpClient(app, await owner.token('write'))
  projects = await owner.ok<Database>('POST', '/databases', { spaceId, parentId: null, title: 'Projects' })
  const options = (names: string[], group?: string[]) => ({
    options: names.map((name, i) => ({
      id: `${name.toLowerCase().slice(0, 3)}${i}`,
      name,
      ...(group ? { group: group[i] } : {}),
    })),
  })
  tasks = await owner.ok<Database>('POST', '/databases', {
    spaceId,
    parentId: null,
    title: 'Tasks',
    properties: [
      { name: 'Status', type: 'status', config: options(['Open', 'Busy', 'Done'], ['todo', 'in_progress', 'done']) },
      { name: 'Area', type: 'select', config: options(['Garden', 'House']) },
      { name: 'Tags', type: 'multi_select', config: options(['Urgent', 'Later', 'Cheap']) },
      { name: 'People', type: 'person', config: {} },
      { name: 'Project', type: 'relation', config: { databaseId: projects.id } },
      { name: 'Paid', type: 'checkbox', config: {} },
      { name: 'Points', type: 'number', config: {} },
      { name: 'Day', type: 'date', config: {} },
      { name: 'Time', type: 'date', config: { withTime: true, withEnd: true } },
      { name: 'Link', type: 'url', config: {} },
      { name: 'Author', type: 'created_by', config: {} },
    ],
  })
  rows.roof = await create({ parentId: projects.id, title: 'New roof' })
  rows.pond = await create({ parentId: projects.id, title: 'Pond' })
  rows.a = await create({
    parentId: tasks.id,
    title: 'Row A',
    properties: {
      Status: 'open',
      Area: 'Garden',
      Tags: ['urgent', 'Later'],
      People: ['Olivia Owner'],
      Project: ['Pond'],
      Paid: 'yes',
      Points: '3',
      Day: '2030-01-31',
      Time: ['2030-01-31T09:00:00Z', '2030-02-02T09:00:00Z'],
    },
  })
  rows.b = await create({
    parentId: tasks.id,
    title: 'Row B',
    properties: { Status: 'Busy', Area: 'House', Tags: ['Cheap'], People: ['Paul Person'], Project: ['new roof'] },
  })
  rows.c = await create({ parentId: tasks.id, title: 'Row C', properties: { Status: 'Done' } })
}, 60_000)

afterAll(async () => {
  await mcp?.close()
  await app?.close()
})

/** Letters of the rows a condition finds. */
async function found(field: string, operator: FilterOperator, value?: unknown): Promise<string> {
  const text = await mcp.ok('query_database', { databaseId: tasks.id, where: [{ field, operator, value }] })
  return [...text.matchAll(/^- Row (\w)/gm)].map((match) => match[1]).join('')
}
const refused = async (field: string, operator: FilterOperator, value?: unknown) => {
  const { text, isError } = await mcp.call('query_database', {
    databaseId: tasks.id,
    where: [{ field, operator, ...(value === undefined ? {} : { value }) }],
  })
  expect(isError, text).toBe(true)
  return text
}

describe('filters with names', () => {
  it.each<[string, FilterOperator, unknown, string]>([
    ['Status', 'equals', 'OPEN', 'A'],
    ['Status', 'not_equals', 'Open', 'BC'],
    ['Status', 'any_of', ['Open', 'Busy'], 'AB'],
    ['Status', 'none_of', ['Open', 'Busy'], 'C'],
    ['Status', 'in_group', ['In progress', 'done'], 'BC'],
    ['Status', 'not_in_group', 'To-do', 'BC'],
    ['Area', 'equals', 'garden', 'A'],
    ['Area', 'not_equals', 'Garden', 'BC'],
    ['Area', 'any_of', 'House', 'B'],
    ['Area', 'none_of', ['House'], 'AC'],
    ['Tags', 'contains', 'Urgent', 'A'],
    ['Tags', 'not_contains', 'Urgent', 'BC'],
    ['Tags', 'any_of', ['cheap', 'later'], 'AB'],
    ['Tags', 'none_of', ['cheap'], 'AC'],
    ['Tags', 'all_of', ['Urgent', 'Later'], 'A'],
    ['People', 'contains', 'olivia owner', 'A'],
    ['People', 'not_contains', 'me', 'BC'],
    ['People', 'any_of', ['me', 'Paul Person'], 'AB'],
    ['People', 'none_of', ['Paul Person'], 'AC'],
    ['People', 'all_of', ['me'], 'A'],
    ['Author', 'equals', 'Olivia Owner', 'ABC'],
    ['Author', 'none_of', ['me'], ''],
    ['Project', 'contains', 'Pond', 'A'],
    ['Project', 'not_contains', 'Pond', 'BC'],
    ['Project', 'any_of', ['Pond', 'New Roof'], 'AB'],
    ['Project', 'all_of', ['New roof'], 'B'],
    ['Paid', 'equals', 'true', 'A'],
    ['Paid', 'not_equals', 'yes', 'BC'],
    ['Points', 'greater', '2', 'A'],
    ['Day', 'on', '2030-01-31', 'A'],
    ['Time', 'ends_on_or_after', '2030-02-02', 'A'],
    ['title', 'contains', 'row c', 'C'],
  ])('%s %s %j finds %s', async (field, operator, value, expected) => {
    expect(await found(field, operator, value)).toBe(expected)
  })

  it('refuses names that do not exist and says which do', async () => {
    expect(await refused('Tags', 'contains', 'Urgend')).toContain(
      '"Urgend" is no option of Tags. Options: Urgent, Later, Cheap.',
    )
    expect(await refused('Tags', 'not_contains', 'Urgend')).toContain('Options: Urgent, Later, Cheap')
    expect(await refused('Status', 'none_of', ['Open', 'Closed'])).toContain('Options: Open, Busy, Done')
    expect(await refused('Status', 'in_group', ['running'])).toContain('Groups: todo, in_progress, done')
    expect(await refused('People', 'contains', 'Olivia')).toContain(`Olivia Owner (${owner.id})`)
    expect(await refused('Project', 'contains', 'Garage')).toMatch(/links to rows of database .* none is called/)
    expect(await refused('Paid', 'equals', 'maybe')).toContain('use true or false')
    expect(await refused('Points', 'greater', 'many')).toContain('Points is a number')
    expect(await refused('Colour', 'is_empty')).toContain('Properties: Status, Area, Tags')
  })

  it('refuses operators and dates that do not fit and says which do', async () => {
    expect(await refused('Status', 'contains', 'Open')).toContain('Possible: any_of, none_of, equals, not_equals')
    expect(await refused('Area', 'in_group', 'done')).not.toMatch(/Possible: .*in_group/)
    expect(await refused('Day', 'within', 'next_month')).toMatch(/this_week, .*next_30d/)
    expect(await refused('Day', 'before', 'next friday')).toMatch(/2030-01-31 .*start_of_week/)
    expect(await refused('Day', 'before', 'next_7d')).toContain('operator within')
    expect(await refused('Area', 'equals', ['Garden', 'House'])).toContain('any_of')
    expect(await refused('Area', 'is' as FilterOperator, 'Garden')).toContain('not_equals')
  })

  it('refuses a condition without a value instead of finding every row', async () => {
    expect(await refused('Area', 'equals')).toContain('needs a value')
    expect(await refused('Tags', 'any_of', [])).toContain('is_empty')
    expect(await found('Area', 'is_empty')).toBe('C')
  })
})

describe('what a database tells about itself', () => {
  it('lists the operators per property and what dates take', async () => {
    const text = await mcp.ok('get_database', { databaseId: tasks.id })
    expect(text).toMatch(/- Status: any_of, none_of, equals, not_equals, in_group/)
    expect(text).toMatch(/- Tags, People, Project: any_of, none_of, all_of, contains, not_contains/)
    expect(text).toMatch(/- Day \(id \w+, date\); day only, no time/)
    expect(text).toMatch(/- Time .*day with time.*\[start, end\]/)
  })

  it('refuses a time where a date has none', async () => {
    const set = { Day: '2030-01-31T09:00:00Z' }
    expect((await mcp.call('update_properties', { pageId: rows.b, set })).text).toContain('days without a time')
  })
})

describe('several rows at once', () => {
  it('changes all of them', async () => {
    const text = await mcp.ok('update_properties', {
      rows: [
        { pageId: rows.a, set: { Status: 'Done' }, remove: { Tags: ['Later'] } },
        { pageId: rows.b, set: { Status: 'done' }, add: { Tags: ['Urgent'] } },
        { pageId: rows.c, set: { Status: 'Done' } },
      ],
    })
    expect(text).toMatch(/^Updated 2 of 3 rows in Tasks .* 1 had these values already/)
    expect(await found('Status', 'equals', 'Done')).toBe('ABC')
    expect(await found('Tags', 'contains', 'Urgent')).toBe('AB')
    expect(await found('Tags', 'contains', 'Later')).toBe('')
    const { items } = await owner.ok<{ items: PropertyLogEntry[] }>('GET', `/pages/${rows.b}/property-log`)
    expect(items[0]!.author.agent).toBe(true)
  })

  it('names every mistake and changes nothing', async () => {
    const { text, isError } = await mcp.call('update_properties', {
      rows: [
        { pageId: rows.a, set: { Points: 99 } },
        { pageId: rows.b, set: { Status: 'Closed' } },
        { pageId: rows.c, add: { Tags: ['Blue'] } },
      ],
    })
    expect(isError).toBe(true)
    expect(text).toContain('2 of 3 rows')
    expect(text).toMatch(new RegExp(`- ${rows.b}: .*Options: Open, Busy, Done`))
    expect(text).toMatch(new RegExp(`- ${rows.c}: .*Options: Urgent, Later, Cheap`))
    expect(await found('Points', 'equals', 99)).toBe('')
  })

  it('names the row that the server refuses and changes nothing', async () => {
    const plain = await create({ spaceId, title: 'No row' })
    const invalid = await mcp.call('update_properties', {
      rows: [
        { pageId: rows.a, set: { Points: 99 } },
        { pageId: rows.b, set: { Link: 'not an address' } },
      ],
    })
    expect(invalid.text).toMatch(new RegExp(`^Nothing was changed. ${rows.b}: Link: not a valid url`))
    const foreign = await mcp.call('update_properties', {
      rows: [
        { pageId: rows.a, set: { Points: 99 } },
        { pageId: plain, set: { Points: 99 } },
      ],
    })
    expect(foreign.text).toContain(`${plain}: The page is not a row of this database`)
    expect(await found('Points', 'equals', 99)).toBe('')
    const twice = { pageId: rows.a, set: { Points: 99 } }
    expect((await mcp.call('update_properties', { rows: [twice, twice] })).text).toContain('given twice')
    expect((await mcp.call('update_properties', { pageId: rows.a, rows: [twice] })).text).toContain('either')
    expect((await mcp.call('update_properties', { set: { Points: 1 } })).text).toContain('Give the pageId')
  })
})

describe('names and values that are easy to get wrong', () => {
  let database: Database
  const row: Record<string, string> = {}
  const option = (id: string, name: string) => ({ id, name })
  const titles = async (where: object[], more: object = {}) =>
    [...(await mcp.ok('query_database', { databaseId: database.id, where, ...more })).matchAll(/^- (.*?) \(/gm)].map(
      (match) => match[1],
    )
  const change = (args: object) => mcp.call('update_properties', args as Record<string, unknown>)
  const values = async (pageId: string) => (await owner.ok('GET', `/pages/${pageId}`)).properties
  const idOf = (name: string) => database.properties.find((property) => property.name === name)!.id

  beforeAll(async () => {
    database = await owner.ok<Database>('POST', '/databases', {
      spaceId,
      parentId: null,
      title: 'Traps',
      properties: [
        { name: 'Twin', type: 'select', config: { options: [option('cccc', 'Same'), option('dddd', 'Same')] } },
        { name: 'Place', type: 'select', config: { options: [option('house', 'Garden'), option('zzzz', 'house')] } },
        { name: 'Points', type: 'number', config: {} },
        { name: 'People', type: 'person', config: {} },
      ],
    })
    const related = { name: 'Link', type: 'relation', config: { databaseId: database.id } }
    await owner.ok('POST', `/databases/${database.id}/properties`, related)
    database = await owner.ok('GET', `/databases/${database.id}`)
    const rollup = (name: string, fn: string) => ({
      name,
      type: 'rollup',
      config: { relationId: idOf('Link'), propertyId: idOf('Points'), function: fn },
    })
    for (const property of [rollup('All points', 'show_original'), rollup('Sum', 'sum')])
      await owner.ok('POST', `/databases/${database.id}/properties`, property)
    database = await owner.ok('GET', `/databases/${database.id}`)
    row.five = await create({ parentId: database.id, title: 'Five', properties: { Points: 5, Place: 'Garden' } })
    row.import = await create({ parentId: database.id, title: `Import ${rows.a}`, properties: { Points: 3 } })
    row.links = await create({
      parentId: database.id,
      title: 'Links',
      properties: { Link: [row.five, row.import], Place: 'zzzz' },
    })
  })

  it('refuses numbers that are not finite instead of finding every row or clearing the value', async () => {
    for (const value of ['1e999', 'Infinity', '-Infinity', 'NaN', '']) {
      const query = { databaseId: database.id, where: [{ field: 'Points', operator: 'less', value }] }
      expect((await mcp.call('query_database', query)).isError, value).toBe(true)
      const { text, isError } = await change({ pageId: row.five, set: { Points: value } })
      expect(isError, value).toBe(true)
      expect(text).toContain('Points is a number')
    }
    expect((await values(row.five!))[idOf('Points')]).toBe(5)
  })

  it('refuses a name that two options have and takes their ids', async () => {
    await owner.ok('PATCH', `/pages/${row.five}/properties`, { set: { [idOf('Twin')]: 'dddd' } })
    const query = { databaseId: database.id, where: [{ field: 'Twin', operator: 'not_equals', value: 'same' }] }
    expect((await mcp.call('query_database', query)).text).toContain('Give one of these ids: cccc, dddd')
    expect((await change({ pageId: row.five, set: { Twin: 'Same' } })).text).toContain('cccc, dddd')
    expect(await titles([{ field: 'Twin', operator: 'equals', value: 'dddd' }])).toEqual(['Five'])
  })

  it('takes a name for a name, even if it is the id of another option', async () => {
    expect(await titles([{ field: 'Place', operator: 'equals', value: 'house' }])).toEqual(['Links'])
    expect(await titles([{ field: 'Place', operator: 'equals', value: 'zzzz' }])).toEqual(['Links'])
  })

  it('looks for a title that has an id in it, and still takes ids and addresses', async () => {
    const linking = (value: string) => titles([{ field: 'Link', operator: 'contains', value }])
    expect(await linking(`Import ${rows.a}`)).toEqual(['Links'])
    for (const value of [
      row.five!,
      row.five!.toUpperCase(),
      `https://wiki.example.com/p/${row.five}`,
      `https://wiki.example.com/p/five-${row.five}`,
      `page:${row.five}`,
    ])
      expect(await linking(value), value).toEqual(['Links'])
    const query = { databaseId: database.id, where: [{ field: 'Link', operator: 'contains', value: `No ${rows.a}` }] }
    expect((await mcp.call('query_database', query)).text).toContain('none is called')
  })

  it('applies the filter of a view together with the conditions', async () => {
    const view = await owner.ok<View>('POST', `/databases/${database.id}/views`, {
      name: 'Only Five',
      type: 'table',
      config: { filter: { kind: 'condition', field: 'title', operator: 'equals', value: 'Five' } },
    })
    const viewId = view.id
    expect(await titles([{ field: 'title', operator: 'is_not_empty' }], { viewId })).toEqual(['Five'])
    expect(await titles([{ field: 'Points', operator: 'equals', value: 3 }], { viewId })).toEqual([])
  })

  it('compares numbers in a rollup, as a list and as a sum', async () => {
    for (const value of [5, '5']) {
      expect(await titles([{ field: 'All points', operator: 'contains', value }]), String(value)).toEqual(['Links'])
      expect(await titles([{ field: 'Sum', operator: 'greater', value }]), String(value)).toEqual(['Links'])
    }
  })

  it('refuses a property that is given twice', async () => {
    const twice = await change({ pageId: row.five, set: { Points: 1, points: 2 } })
    expect(twice.text).toContain('Points is given twice in "set"')
    const both = await change({ pageId: row.five, add: { People: ['me'], [idOf('People')]: ['me'] } })
    expect(both.text).toContain('given twice in "add"')
    expect((await values(row.five!))[idOf('Points')]).toBe(5)
  })

  it('finds and removes people whose account is disabled, but assigns them nothing new', async () => {
    const dora = await app.user('Dora Departed')
    await change({ pageId: row.five, add: { People: ['Dora Departed', 'me'] } })
    await app.ctx.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', dora.id).execute()
    expect(await titles([{ field: 'People', operator: 'contains', value: 'dora departed' }])).toEqual(['Five'])
    expect((await change({ pageId: row.links, add: { People: ['Dora Departed'] } })).text).toContain('Nobody is called')
    expect((await change({ pageId: row.five, remove: { People: ['Dora Departed'] } })).isError).toBeFalsy()
    expect((await values(row.five!))[idOf('People')]).toEqual([owner.id])
  })

  it('finds a short name that is part of many others', async () => {
    for (let i = 10; i < 31; i++) await app.user(`Alba Lee-${i}`)
    const lee = await app.user('Lee')
    expect(await mcp.ok('list_users', { query: 'lee' })).toMatch(/^- Lee \(/m)
    expect((await change({ pageId: row.links, set: { People: ['Lee'] } })).isError).toBeFalsy()
    expect((await values(row.links!))[idOf('People')]).toEqual([lee.id])
  })
})
