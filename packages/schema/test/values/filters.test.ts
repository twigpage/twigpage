import { describe, expect, it } from 'vitest'
import type { FilterCondition, PropertyDefinition } from '../../src/api/index.ts'
import { idProblem, isDayValue, isUuid, leftovers, missingValue, valueProblem } from '../../src/values/index.ts'

const def = (type: string, config: object = {}) => ({ type, config }) as unknown as PropertyDefinition
const date = def('date', { withTime: false, withEnd: false })
const person = def('person', { single: false, notify: true })
const relation = def('relation', { databaseId: '0193a5b2-1111-7000-8000-000000000001' })
const options = [
  { id: 'opta', name: 'A', color: 'red', group: 'todo' },
  { id: 'optb', name: 'B', color: 'red', group: 'done' },
]
const status = def('status', { options, defaultOptionId: null })
const c = (operator: string, value: unknown) => ({ operator, value }) as Pick<FilterCondition, 'operator' | 'value'>
const fits = (d: PropertyDefinition | null, operator: string, value: unknown) =>
  valueProblem(d, c(operator, value)) === null &&
  [value].flat().every((id) => typeof id !== 'string' || idProblem(d, c(operator, value), id) === null)

describe('values of filter conditions, as the server checks them', () => {
  it('takes days, date-times with a zone and relative days', () => {
    for (const value of ['2030-01-31', '2028-02-29', '2030-01-31T10:00:00Z', '2030-01-31T10:00:00+01:00', 'today'])
      expect(isDayValue(value), value).toBe(true)
    for (const value of ['TODAY', 'end_of_month', '+3d', '-2w', '+1m', '-1y', '+9999d'])
      expect(isDayValue(value), value).toBe(true)
  })

  it('refuses days that do not exist and dates with something after them', () => {
    for (const value of ['2030-02-30', '2030-01-31x', '0999-01-01', '2030-01-31T25:00:00Z', 'soon', '+12345d'])
      expect(fits(date, 'on', value), value).toBe(false)
  })

  it('refuses a date-time without a zone, which has no day of its own', () => {
    expect(fits(date, 'on', '2030-01-31T10:00:00')).toBe(false)
    expect(fits(date, 'on', '2030-01-31T10:00:00Z')).toBe(true)
  })

  it('takes relative days with spaces around them', () => {
    expect(fits(date, 'on', ' today')).toBe(true)
    expect(fits(date, 'before', 'today ')).toBe(true)
  })

  it('takes ranges only with within, and says so', () => {
    expect(fits(date, 'within', 'this_week')).toBe(true)
    expect(fits(date, 'within', 'today_and_more')).toBe(false)
    expect(valueProblem(date, c('on', 'this_week'))).toContain('Ranges need the operator within.')
  })

  it('takes only ids in the form the API gives them', () => {
    expect(isUuid('0193a5b2-1111-7000-8000-000000000001')).toBe(true)
    expect(isUuid('0193a5b2-0000-0000-0000-000000000000')).toBe(false)
    expect(fits(person, 'any_of', ['0193a5b2-0000-0000-0000-000000000000'])).toBe(false)
    expect(fits(relation, 'contains', '0193a5b2-0000-0000-0000-000000000000')).toBe(false)
    expect(fits(person, 'any_of', ['me', '0193a5b2-1111-7000-8000-000000000001'])).toBe(true)
  })

  it('takes one value where the operator compares one', () => {
    expect(fits(status, 'equals', ['opta'])).toBe(false)
    expect(fits(def('created_by'), 'not_equals', ['me'])).toBe(false)
    expect(fits(status, 'any_of', 'opta')).toBe(true)
  })

  it('takes only known status groups', () => {
    expect(fits(status, 'in_group', ['todo', 'done'])).toBe(true)
    expect(fits(status, 'in_group', ['later'])).toBe(false)
  })

  it('checks the ids of a condition even where the operator needs no value', () => {
    expect(fits(status, 'is_empty', 'gone')).toBe(false)
    expect(fits(status, 'is_empty', null)).toBe(true)
  })

  it('leaves out what has no value instead of refusing it', () => {
    expect(missingValue(c('equals', ''))).toBe(true)
    expect(missingValue(c('any_of', []))).toBe(true)
    expect(missingValue(c('is_empty', null))).toBe(false)
    expect(fits(status, 'any_of', [''])).toBe(true)
    expect(fits(def('number'), 'equals', Number.NaN)).toBe(false)
    expect(fits(def('checkbox'), 'equals', 'yes')).toBe(false)
    expect(fits(def('files'), 'is_not_empty', null)).toBe(true)
  })

  it('collects the values of a saved filter, which stay valid', () => {
    const saved = leftovers({
      kind: 'and',
      items: [
        { kind: 'condition', field: 'a', operator: 'any_of', value: ['x', 'y'] },
        { kind: 'condition', field: 'b', operator: 'equals', value: 3 },
      ],
    })
    expect([...saved]).toEqual(['x', 'y'])
  })
})
