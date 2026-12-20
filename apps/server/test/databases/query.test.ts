import type { Database, Property, QueryResult, Row, Sort } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type DbTest, dbTest, option } from './support.ts'

const seed = Number(process.env.QUERY_SEED ?? Date.now() % 2_147_483_647)
console.log(`query.test.ts seed: ${seed} (repeat with QUERY_SEED=${seed})`)

function random(start: number) {
  let a = start >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { next, pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]! }
}

const collator = new Intl.Collator('und')

describe('sorting and paging', () => {
  let t: DbTest
  let database: Database
  let rows: Row[]
  const id = (name: string) => database.properties.find((p: Property) => p.name === name)!.id

  beforeAll(async () => {
    t = await dbTest()
    database = await t.database('Sorted', [
      { name: 'Number', type: 'number', config: {} },
      { name: 'Select', type: 'select', config: { options: [option('Zeta', 'optz'), option('Alpha', 'opta')] } },
      { name: 'Date', type: 'date', config: { withTime: true } },
      { name: 'Check', type: 'checkbox', config: {} },
      { name: 'Text', type: 'text', config: {} },
    ])
    const r = random(seed)
    const titles = ['b', 'A', 'a', 'ä', 'Ä', 'z', 'Zebra', 'äpfel', 'Apfel', '', 'Österreich', 'Ostern', 'ß', 'ss']
    for (let i = 0; i < 45; i++) {
      await t.row(database.id, r.pick(titles), {
        [id('Number')]: r.pick([null, 1, 2, 2, 3, -1]),
        [id('Select')]: r.pick([null, 'optz', 'opta']),
        [id('Date')]: r.pick([
          null,
          { start: '2030-01-01', end: null },
          { start: '2030-01-01T10:00:00+02:00', end: null },
          { start: '2029-12-31T23:00:00Z', end: null },
        ]),
        [id('Check')]: r.next() < 0.5,
        [id('Text')]: r.pick(['x', 'y', null]),
      })
    }
    rows = await t.all(database.id)
  })
  afterAll(() => t.close())

  /** Expected order: empty values last in both directions, then the id. */
  function reference(sorts: Sort[]): string[] {
    const key = (row: Row, field: string): string | number | boolean | null => {
      if (field === 'title') return row.title === '' ? null : row.title
      const value = row.properties[field]
      if (field === id('Select')) return value === 'optz' ? 1 : value === 'opta' ? 2 : null
      if (field === id('Date')) {
        const start = (value as { start: string } | null)?.start
        return start ? Date.parse(start.length === 10 ? `${start}T00:00:00Z` : start) : null
      }
      return (value as string | number | boolean | null) ?? null
    }
    return [...rows]
      .sort((a, b) => {
        for (const sort of sorts) {
          const [x, y] = [key(a, sort.field), key(b, sort.field)]
          if (x === null || y === null) {
            if (x !== y) return x === null ? 1 : -1
            continue
          }
          let c = typeof x === 'string' ? collator.compare(x, y as string) : x < y ? -1 : x > y ? 1 : 0
          if (sort.direction === 'desc') c = -c
          if (c !== 0) return c
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      })
      .map((row) => row.id)
  }

  const combos = (): Sort[][] => [
    [{ field: 'title', direction: 'asc' }],
    [{ field: 'title', direction: 'desc' }],
    [{ field: id('Number'), direction: 'asc' }],
    [
      { field: id('Number'), direction: 'desc' },
      { field: 'title', direction: 'asc' },
    ],
    [
      { field: id('Select'), direction: 'asc' },
      { field: id('Number'), direction: 'desc' },
    ],
    [{ field: id('Date'), direction: 'desc' }],
    [
      { field: id('Check'), direction: 'asc' },
      { field: id('Text'), direction: 'desc' },
      { field: id('Number'), direction: 'asc' },
    ],
  ]

  it('sorts like the reference: ICU order for text, option order, empty last', async () => {
    for (const sorts of combos()) {
      const result = await t.query(database.id, { sorts, limit: 500 })
      expect(
        result.rows.map((row) => row.id),
        JSON.stringify(sorts),
      ).toEqual(reference(sorts))
    }
  })

  it('pages through every row exactly once, also with equal values and descending sorts', async () => {
    for (const sorts of combos()) {
      for (const limit of [1, 4, 7]) {
        const seen = (await t.all(database.id, { sorts, limit })).map((row) => row.id)
        expect(seen, `${JSON.stringify(sorts)} limit ${limit}`).toEqual(reference(sorts))
      }
    }
  })

  it('keeps paging stable while rows are added', async () => {
    const sorts: Sort[] = [{ field: id('Number'), direction: 'desc' }]
    const before = reference(sorts)
    const seen: string[] = []
    let cursor: string | null = null
    let added = 0
    do {
      const page: QueryResult = await t.query(database.id, { sorts, limit: 5, cursor })
      seen.push(...page.rows.map((row) => row.id))
      cursor = page.nextCursor
      // New rows with values before, between and after the ones already read.
      await Promise.all([5, 2, -5].map((n) => t.row(database.id, `new ${added++}`, { [id('Number')]: n })))
    } while (cursor)
    expect(new Set(seen).size).toBe(seen.length)
    for (const rowId of before) expect(seen).toContain(rowId)
    rows = await t.all(database.id)
  })

  it('jumps to a place in the list and goes on from there', async () => {
    for (const sorts of combos()) {
      const expected = reference(sorts)
      const jump = await t.query(database.id, { sorts, limit: 5, offset: 20 })
      expect(jump.total).toBe(expected.length)
      expect(jump.rows.map((row) => row.id)).toEqual(expected.slice(20, 25))
      const next = await t.query(database.id, { sorts, limit: 5, cursor: jump.nextCursor })
      expect(next.rows.map((row) => row.id)).toEqual(expected.slice(25, 30))
    }
    const end = await t.query(database.id, { limit: 5, offset: 10_000 })
    expect(end).toMatchObject({ rows: [], nextCursor: null, total: rows.length })
    const both = await t.owner.request('POST', `/databases/${database.id}/query`, {
      offset: 5,
      cursor: (await t.query(database.id, { limit: 2 })).nextCursor,
    })
    expect(both.status).toBe(400)
  })

  it('refuses foreign and broken cursors', async () => {
    const first = await t.query(database.id, { limit: 2 })
    const other = await t.owner.request('POST', `/databases/${database.id}/query`, {
      limit: 2,
      cursor: first.nextCursor,
      sorts: [{ field: 'title', direction: 'asc' }],
    })
    expect(other.status).toBe(400)
    for (const cursor of ['garbage', Buffer.from('{"s":1}').toString('base64url'), "'; select 1; --"]) {
      const reply = await t.owner.request('POST', `/databases/${database.id}/query`, { limit: 2, cursor })
      expect(reply.status).toBe(400)
    }
  })

  it('refuses sorting by unknown fields and lists', async () => {
    const multi = await t.property(database.id, { name: 'Files', type: 'files', config: {} })
    for (const field of ['zzzz9999', multi.id, 'title; drop table pages'])
      expect(
        (await t.owner.request('POST', `/databases/${database.id}/query`, { sorts: [{ field, direction: 'asc' }] }))
          .status,
      ).toBe(400)
  })
})
