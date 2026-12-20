import { FILTER_OPERATORS, type Filter, type FilterCondition, type Property, type Row } from '@twigpage/schema/api'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { operatorsFor } from '../../src/databases/filter.ts'
import { matches, type RefContext } from './reference.ts'
import { type DbTest, dbTest, option } from './support.ts'

/**
 * Filters through the real query against a JavaScript reference, with random rows and random filter trees. The seed is
 * printed and can be set with `FILTER_SEED`.
 */
const seed = Number(process.env.FILTER_SEED ?? Date.now() % 2_147_483_647)
console.log(`filters.test.ts seed: ${seed} (repeat with FILTER_SEED=${seed})`)

function random(seedValue: number) {
  let a = seedValue >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!
  const subset = <T>(list: readonly T[]): T[] => list.filter(() => next() < 0.4)
  return { next, pick, subset }
}

const pad = (n: number) => String(n).padStart(2, '0')
const dayOffset = (days: number) => {
  const d = new Date(Date.now() + days * 86_400_000)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}

const TEXTS = ['', 'a', 'A', 'ab', 'Äb', 'bä', 'xyz', 'a b', '50%', 'a_b', "it's", 'back\\slash', 'ÄÖÜ']
const TEXT_VALUES = ['a', 'A', 'b', 'ä', 'Ä', '%', '_', "'", '\\', 'ab', 'xyz', '', null, "'; drop table pages; --"]
const NUMBERS = [null, -1.5, 0, 1, 2, 2.5, 100]
const NUMBER_VALUES = [-1.5, 0, 1, 2.5, 3, null]
const RELATIVE = [
  'today',
  'yesterday',
  'tomorrow',
  '-3d',
  '+3d',
  '-1w',
  '+1w',
  '-1m',
  '+1m',
  '-1y',
  'start_of_week',
  'end_of_week',
  'start_of_month',
  'end_of_month',
  'start_of_year',
  'end_of_year',
]
const RANGES = [
  'today',
  'this_week',
  'this_month',
  'this_year',
  'past_7d',
  'past_30d',
  'past_365d',
  'next_7d',
  'next_30d',
  'next_365d',
]
const ZONES = ['UTC', 'Europe/Berlin', 'America/New_York', 'Pacific/Auckland', 'Asia/Kolkata']

describe('filters against the reference', () => {
  let t: DbTest
  let oldView: string
  let databaseId: string
  let properties: Property[]
  let rows: Row[]
  let other: string
  let linkTargets: string[]
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    t = await dbTest()
    const second = await t.app.user('Second')
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: second.id, role: 'edit' })
      .execute()
    const targets = await t.database('Targets')
    other = second.id
    linkTargets = [await t.row(targets.id, 'One'), await t.row(targets.id, 'Two'), await t.row(targets.id, 'Three')]
    const database = await t.database('Random', [
      { name: 'Text', type: 'text', config: {} },
      { name: 'Number', type: 'number', config: {} },
      {
        name: 'Select',
        type: 'select',
        config: { options: [option('A', 'sela'), option('B', 'selb'), option('C', 'selc')] },
      },
      {
        name: 'Multi',
        type: 'multi_select',
        config: { options: [option('X', 'mulx'), option('Y', 'muly'), option('Z', 'mulz')] },
      },
      {
        name: 'Status',
        type: 'status',
        config: {
          options: [
            option('Open', 'staa', { group: 'todo' }),
            option('Doing', 'stab', { group: 'in_progress' }),
            option('Done', 'stac', { group: 'done' }),
          ],
        },
      },
      { name: 'Date', type: 'date', config: { withTime: true, withEnd: true } },
      { name: 'Person', type: 'person', config: {} },
      { name: 'Check', type: 'checkbox', config: {} },
      { name: 'Url', type: 'url', config: {} },
      { name: 'Link', type: 'relation', config: { databaseId: targets.id } },
    ])
    databaseId = database.id
    properties = database.properties
    for (const p of properties) ids[p.name] = p.id

    const r = random(seed)
    const dates = () => {
      const roll = r.next()
      if (roll < 0.15) return null
      const offset = Math.floor(r.next() * 80) - 40
      if (roll < 0.4) return { start: dayOffset(offset), end: null }
      if (roll < 0.6) return { start: dayOffset(offset), end: dayOffset(offset + 1 + Math.floor(r.next() * 40)) }
      const time = r.pick(['T23:30:00Z', 'T00:30:00+02:00', 'T12:00:00Z', 'T05:00:00-05:00', 'T11:45:00+13:00'])
      return { start: `${dayOffset(offset)}${time}`, end: null }
    }
    for (let i = 0; i < 60; i++) {
      const set: Record<string, unknown> = {
        [ids.Text!]: r.pick(TEXTS),
        [ids.Number!]: r.pick(NUMBERS),
        [ids.Select!]: r.pick([null, 'sela', 'selb', 'selc']),
        [ids.Multi!]: r.subset(['mulx', 'muly', 'mulz']),
        [ids.Status!]: r.pick([null, 'staa', 'stab', 'stac']),
        [ids.Date!]: dates(),
        [ids.Person!]: r.subset([t.owner.id, second.id]),
        [ids.Check!]: r.next() < 0.5,
        [ids.Url!]: r.pick([null, 'https://example.com/a', 'https://EXAMPLE.com/b%20c']),
        [ids.Link!]: r.subset(linkTargets),
      }
      await t.row(databaseId, r.pick(TEXTS), set)
    }
    rows = await t.all(databaseId)
    expect(rows).toHaveLength(60)

    // The option `nope` was deleted: only filters of a view that had it may still name it.
    const view = await t.owner.ok('POST', `/databases/${databaseId}/views`, { name: 'Old', type: 'table', config: {} })
    oldView = view.id
    const filter = { kind: 'condition', field: ids.Select, operator: 'any_of', value: ['nope'] }
    await t.app.ctx.db
      .updateTable('views')
      .set({ config: JSON.stringify({ ...view.config, filter }) })
      .where('id', '=', oldView)
      .execute()
  })
  afterAll(() => t.close())

  const valuesFor = (property: Property | null, operator: string): unknown[] => {
    const type = property?.type ?? 'text'
    if (operator === 'is_empty' || operator === 'is_not_empty') return [null]
    switch (type) {
      case 'text':
      case 'url':
        return TEXT_VALUES
      case 'number':
        return NUMBER_VALUES
      case 'select':
        return operator === 'equals' || operator === 'not_equals'
          ? ['sela', 'selb', 'nope', null]
          : [['sela'], ['selb', 'selc'], ['nope'], []]
      case 'status':
        if (operator === 'in_group' || operator === 'not_in_group') return [['todo'], ['in_progress', 'done'], []]
        return operator === 'equals' || operator === 'not_equals'
          ? ['staa', 'stac', null]
          : [['staa'], ['stab', 'stac']]
      case 'multi_select':
        return operator === 'contains' || operator === 'not_contains'
          ? ['mulx', 'muly', 'nope']
          : [['mulx'], ['mulx', 'muly'], ['mulz', 'nope'], []]
      case 'person':
        return operator === 'contains' || operator === 'not_contains'
          ? ['me', other]
          : [['me'], [other], ['me', other], []]
      case 'relation':
        return operator === 'contains' || operator === 'not_contains'
          ? [linkTargets[0], linkTargets[2]]
          : [[linkTargets[0]], linkTargets.slice(0, 2), []]
      case 'checkbox':
        return [true, false]
      case 'date':
        if (operator === 'within') return RANGES
        return [...RELATIVE, dayOffset(0), dayOffset(-5), dayOffset(10), `${dayOffset(1)}T01:00:00+05:00`, null]
      default:
        return [null]
    }
  }

  const fields = () => [null, ...properties]
  const operatorsOf = (property: Property | null): string[] => {
    const type = property?.type ?? 'text'
    const kind =
      type === 'url'
        ? 'text'
        : type === 'select' || type === 'status'
          ? 'option'
          : type === 'multi_select'
            ? 'options'
            : type === 'person'
              ? 'people'
              : type
    return operatorsFor(kind as never).filter((op) => (op !== 'in_group' && op !== 'not_in_group') || type === 'status')
  }

  async function check(filter: Filter, timeZone: string) {
    const ctx: RefContext = { properties, me: t.owner.id, timeZone, now: new Date() }
    const expected = rows
      .filter((row) => matches(filter, row, ctx))
      .map((row) => row.id)
      .sort()
    const result = await t.query(databaseId, { viewId: oldView, filter, timeZone, limit: 500 })
    const actual = result.rows.map((row) => row.id).sort()
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      throw new Error(
        `Mismatch for ${JSON.stringify(filter)} in ${timeZone}: expected ${expected.length}, got ${actual.length}`,
      )
    expect(result.total).toBe(expected.length)
  }

  it('gives every operator of every type the documented result', async () => {
    let count = 0
    for (const property of fields()) {
      for (const operator of operatorsOf(property)) {
        for (const value of valuesFor(property, operator)) {
          const condition = { kind: 'condition', field: property?.id ?? 'title', operator, value } as FilterCondition
          for (const zone of property?.type === 'date' ? ZONES.slice(0, 3) : ['UTC']) {
            await check(condition, zone)
            count++
          }
        }
      }
    }
    expect(count).toBeGreaterThan(400)
  }, 300_000)

  it('refuses operators that do not fit the type', async () => {
    for (const property of fields()) {
      const fitting = operatorsOf(property)
      for (const operator of FILTER_OPERATORS.filter((op) => !fitting.includes(op))) {
        const reply = await t.owner.request('POST', `/databases/${databaseId}/query`, {
          filter: { kind: 'condition', field: property?.id ?? 'title', operator, value: 'x' },
        })
        expect(reply.status, `${property?.type ?? 'title'} ${operator}`).toBe(400)
      }
    }
  })

  it('matches random filter trees', async () => {
    const conditionArb = fc
      .constantFrom(...fields())
      .chain((property) =>
        fc
          .constantFrom(...operatorsOf(property))
          .chain((operator) =>
            fc
              .constantFrom(...valuesFor(property, operator))
              .map(
                (value) => ({ kind: 'condition', field: property?.id ?? 'title', operator, value }) as FilterCondition,
              ),
          ),
      )
    const treeArb: fc.Arbitrary<Filter> = fc.letrec<{ node: Filter }>((tie) => ({
      node: fc.oneof(
        { depthSize: 'small', withCrossShrink: true },
        conditionArb,
        fc.record({
          kind: fc.constantFrom('and' as const, 'or' as const),
          items: fc.array(tie('node'), { maxLength: 4 }),
        }),
      ),
    })).node
    await fc.assert(
      fc.asyncProperty(treeArb, fc.constantFrom(...ZONES), (filter, zone) => check(filter, zone)),
      { seed, numRuns: 200 },
    )
  }, 120_000)

  it('combines the filter of a view with an extra filter', async () => {
    const view = await t.owner.ok('POST', `/databases/${databaseId}/views`, {
      name: 'Checked',
      type: 'table',
      config: { filter: { kind: 'condition', field: ids.Check, operator: 'equals', value: true } },
    })
    const extra: Filter = { kind: 'condition', field: ids.Number!, operator: 'greater', value: 0 }
    const ctx: RefContext = { properties, me: t.owner.id, timeZone: 'UTC', now: new Date() }
    const expected = rows
      .filter((row) => row.properties[ids.Check!] === true && matches(extra, row, ctx))
      .map((row) => row.id)
      .sort()
    const result = await t.query(databaseId, { viewId: view.id, extraFilter: extra, limit: 500 })
    expect(result.rows.map((row) => row.id).sort()).toEqual(expected)
  })

  it('searches title and text-like properties, ignoring case', async () => {
    const result = await t.query(databaseId, { search: 'äB', limit: 500 })
    const expected = rows
      .filter((row) =>
        [row.title, row.properties[ids.Text!], row.properties[ids.Url!]]
          .filter((v): v is string => typeof v === 'string')
          .join(' ')
          .toLowerCase()
          .includes('äb'),
      )
      .map((row) => row.id)
      .sort()
    expect(result.rows.map((row) => row.id).sort()).toEqual(expected)
  })
})
