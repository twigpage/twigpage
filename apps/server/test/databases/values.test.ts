import type { Database, Property } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type DbTest, dbTest, option } from './support.ts'

/** Every property type with valid and invalid values, through `PATCH /pages/:id/properties`. */
describe('property values', () => {
  let t: DbTest
  let database: Database
  let other: Database
  const prop = (name: string): Property => database.properties.find((p) => p.name === name)!

  beforeAll(async () => {
    t = await dbTest()
    other = await t.database('Other')
    database = await t.database('Values', [
      { name: 'Text', type: 'text', config: {} },
      { name: 'Number', type: 'number', config: {} },
      { name: 'Select', type: 'select', config: { options: [option('A', 'opta'), option('B', 'optb')] } },
      { name: 'Multi', type: 'multi_select', config: { options: [option('X', 'optx'), option('Y', 'opty')] } },
      {
        name: 'Status',
        type: 'status',
        config: {
          options: [option('Open', 'open1', { group: 'todo' }), option('Done', 'done1', { group: 'done' })],
        },
      },
      { name: 'Date', type: 'date', config: {} },
      { name: 'When', type: 'date', config: { withTime: true, withEnd: true } },
      { name: 'Person', type: 'person', config: {} },
      { name: 'Owner', type: 'person', config: { single: true } },
      { name: 'Check', type: 'checkbox', config: {} },
      { name: 'Url', type: 'url', config: {} },
      { name: 'Email', type: 'email', config: {} },
      { name: 'Phone', type: 'phone', config: {} },
      { name: 'Files', type: 'files', config: {} },
      { name: 'Link', type: 'relation', config: { databaseId: other.id } },
      { name: 'Number id', type: 'unique_id', config: { prefix: 'T-' } },
      { name: 'Created', type: 'created_time', config: {} },
      { name: 'Creator', type: 'created_by', config: {} },
      { name: 'Edited', type: 'edited_time', config: {} },
      { name: 'Editor', type: 'edited_by', config: {} },
    ])
  })
  afterAll(() => t.close())

  const valid: [string, unknown, unknown?][] = [
    ['Text', 'hello'],
    ['Text', '', null],
    ['Number', 12.5],
    ['Number', -3],
    ['Select', 'opta'],
    ['Multi', ['optx', 'opty', 'optx'], ['optx', 'opty']],
    ['Status', 'done1'],
    ['Date', { start: '2030-01-31', end: null }],
    ['When', { start: '2030-01-31T10:00:00+01:00', end: '2030-02-01T10:00:00Z' }],
    ['When', { start: '2030-01-31', end: null }],
    ['Check', true],
    ['Check', false],
    ['Url', 'https://example.com/a?b=c'],
    ['Url', 'mailto:someone@example.com'],
    ['Email', 'someone@example.com'],
    ['Phone', '+49 (0)30 123-456'],
  ]
  it.each(valid)('stores %s = %j', async (name, value, expected = value) => {
    const row = await t.row(database.id, 'Row')
    const result = await t.change(row, { set: { [prop(name).id]: value as never } })
    expect(result.row.properties[prop(name).id]).toEqual(name === 'Check' ? value : expected)
  })

  const invalid: [string, unknown][] = [
    ['Text', 5],
    ['Text', 'x'.repeat(10_001)],
    ['Number', 'five'],
    ['Select', 'nope'],
    ['Select', ['opta']],
    ['Multi', ['optx', 'nope']],
    ['Multi', 'optx'],
    ['Status', 'opta'],
    ['Date', { start: '2030-02-30', end: null }],
    ['Date', { start: '31.01.2030', end: null }],
    ['Date', { start: '2030-01-31T10:00:00Z', end: null }],
    ['Date', { start: '2030-01-31', end: '2030-02-01' }],
    ['When', { start: '2030-02-01', end: '2030-01-31' }],
    ['When', { start: '2030-01-31T10:00:00', end: null }],
    ['Check', 'yes'],
    ['Url', 'javascript:alert(1)'],
    ['Url', 'JAVASCRIPT:alert(1)'],
    ['Url', 'data:text/html,<script>alert(1)</script>'],
    ['Url', 'vbscript:msgbox'],
    ['Url', 'example.com'],
    ['Url', 'https://exa mple.com'],
    ['Email', 'not an email'],
    ['Email', 'a@b'],
    ['Phone', 'call me'],
    ['Phone', '12'],
    ['Person', ['not-a-uuid']],
    ['Person', ['01890000-0000-7000-8000-000000000000']],
    ['Owner', ['01890000-0000-7000-8000-000000000000', '01890000-0000-7000-8000-000000000001']],
    ['Files', ['01890000-0000-7000-8000-000000000000']],
    ['Link', ['01890000-0000-7000-8000-000000000000']],
    ['Number id', 5],
    ['Created', '2030-01-01T00:00:00Z'],
    ['Creator', null],
    ['Edited', null],
    ['Editor', null],
  ]
  it.each(invalid)('refuses %s = %j', async (name, value) => {
    const row = await t.row(database.id, 'Row')
    const reply = await t.owner.request('PATCH', `/pages/${row}/properties`, { set: { [prop(name).id]: value } })
    expect(reply.status).toBe(400)
    expect(reply.body.error.code).toBe('bad_request')
  })

  it('refuses unknown properties, add on single values and lists that are too long', async () => {
    const row = await t.row(database.id, 'Row')
    const tryChange = (change: unknown) => t.owner.request('PATCH', `/pages/${row}/properties`, change)
    expect((await tryChange({ set: { zzzz1234: 'x' } })).status).toBe(400)
    expect((await tryChange({ add: { [prop('Text').id]: ['x'] } })).status).toBe(400)
    expect(
      (await tryChange({ set: { [prop('Multi').id]: ['optx'] }, add: { [prop('Multi').id]: ['opty'] } })).status,
    ).toBe(400)
    expect((await tryChange({ add: { [prop('Multi').id]: Array.from({ length: 1001 }, () => 'optx') } })).status).toBe(
      400,
    )
    expect((await tryChange({ set: { title: 'x'.repeat(2001) } })).status).toBe(400)
  })

  it('refuses numbers that are not finite', async () => {
    const row = await t.row(database.id, 'Row')
    // JSON has no infinity, but a number too large for a double becomes one when parsed.
    const reply = await t.app.http.inject({
      method: 'PATCH',
      url: `/api/v1/pages/${row}/properties`,
      headers: { cookie: t.owner.cookie, 'x-csrf-token': t.owner.csrfToken, 'content-type': 'application/json' },
      payload: `{"set":{"${prop('Number').id}":1e400}}`,
    })
    expect(reply.statusCode).toBe(400)
  })

  it('fills computed values and people', async () => {
    const row = await t.row(database.id, 'Computed')
    const { row: result, users } = await t.change(row, { set: { [prop('Person').id]: [t.owner.id] } })
    expect(result.properties[prop('Number id').id]).toBeGreaterThan(0)
    expect(result.properties[prop('Creator').id]).toBe(t.owner.id)
    expect(result.properties[prop('Editor').id]).toBe(t.owner.id)
    expect(typeof result.properties[prop('Created').id]).toBe('string')
    expect(users[t.owner.id]?.name).toBe('Owner')
  })

  it('applies add and remove and changes the title with a log entry', async () => {
    const row = await t.row(database.id, 'Lists')
    const multi = prop('Multi').id
    await t.change(row, { add: { [multi]: ['optx'] } })
    await t.change(row, { add: { [multi]: ['opty'] } })
    let result = await t.change(row, { remove: { [multi]: ['optx'] }, set: { title: 'Renamed' } })
    expect(result.row.properties[multi]).toEqual(['opty'])
    expect(result.row.title).toBe('Renamed')
    result = await t.change(row, { remove: { [multi]: ['opty'] } })
    expect(result.row.properties[multi]).toBeNull()
    const log = await t.owner.ok('GET', `/pages/${row}/property-log`)
    const fields = log.items.map((item: { field: string }) => item.field)
    expect(fields.filter((f: string) => f === multi)).toHaveLength(4)
    expect(fields).toContain('title')
    const last = log.items.find((item: { field: string }) => item.field === multi)
    expect(last).toMatchObject({
      oldValue: ['opty'],
      newValue: null,
      author: { user: { id: t.owner.id }, agent: false },
    })
  })

  it('pages through the log', async () => {
    const row = await t.row(database.id, 'Log')
    for (let i = 0; i < 7; i++) await t.change(row, { set: { [prop('Number').id]: i } })
    const seen: number[] = []
    let cursor: string | null = null
    do {
      const page: { items: { newValue: number }[]; nextCursor: string | null } = await t.owner.ok(
        'GET',
        `/pages/${row}/property-log?limit=3${cursor ? `&cursor=${cursor}` : ''}`,
      )
      seen.push(...page.items.map((item) => item.newValue))
      cursor = page.nextCursor
    } while (cursor)
    expect(seen).toEqual([6, 5, 4, 3, 2, 1, 0])
  })

  it('refuses changes without edit and hides rows without access', async () => {
    const reader = await t.app.user('Reader')
    const stranger = await t.app.user('Stranger')
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: reader.id, role: 'view' })
      .execute()
    const row = await t.row(database.id, 'Protected')
    const change = { set: { [prop('Text').id]: 'x' } }
    expect((await reader.request('PATCH', `/pages/${row}/properties`, change)).status).toBe(403)
    expect((await stranger.request('PATCH', `/pages/${row}/properties`, change)).status).toBe(404)
    expect((await stranger.request('GET', `/pages/${row}/property-log`)).status).toBe(404)
    const token = await t.owner.token('read')
    const reply = await t.app.http.inject({
      method: 'PATCH',
      url: `/api/v1/pages/${row}/properties`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: JSON.stringify(change),
    })
    expect(reply.statusCode).toBe(403)
  })
})
