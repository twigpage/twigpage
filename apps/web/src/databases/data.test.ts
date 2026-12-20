import type { Row } from '@twigpage/schema/api'
import { describe, expect, it } from 'vitest'
import { appendRows, mapRows, type RowSet } from './data.ts'
import { emptyRefs } from './model/values.ts'

const row = (n: number): Row => ({
  id: `row-${n}`,
  title: `Row ${n}`,
  icon: null,
  cover: null,
  properties: {},
  createdAt: '2030-01-01T00:00:00.000Z',
  updatedAt: '2030-01-01T00:00:00.000Z',
})
const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row(from + i))
const titles = (set: RowSet) => set.rows.map((r) => r.title)
/** Rows 0 to 9 of 100, and rows 50 to 59 because somebody jumped there. */
const jumped = (): RowSet => ({
  rows: rows(0, 10),
  refs: emptyRefs(),
  nextCursor: 'after 9',
  total: 100,
  ahead: { from: 50, rows: rows(50, 60), nextCursor: 'after 59' },
})

describe('rows loaded ahead', () => {
  it('stay apart until the gap before them is filled, then both are one list', () => {
    const closer = appendRows(jumped(), rows(10, 40), 'after 39')
    expect(closer.rows).toHaveLength(40)
    expect(closer.ahead?.from).toBe(50)
    const joined = appendRows(closer, rows(40, 55), 'after 54')
    expect(titles(joined)).toEqual(rows(0, 60).map((r) => r.title))
    expect(joined.nextCursor).toBe('after 59')
    expect(joined.ahead).toBeUndefined()
  })

  it('are changed and removed like all others', () => {
    const changed = mapRows(jumped(), (r) => (r.id === 'row-55' ? { ...r, title: 'New' } : r))
    expect(changed.ahead?.rows[5]?.title).toBe('New')
    expect(changed.total).toBe(100)
    const removed = mapRows(jumped(), (r) => (r.id === 'row-3' || r.id === 'row-55' ? null : r))
    expect(removed.rows).toHaveLength(9)
    expect(removed.ahead).toMatchObject({ from: 49 })
    expect(removed.ahead?.rows).toHaveLength(9)
    expect(removed.total).toBe(98)
  })

  it('keeps the same set when nothing changed', () => {
    const set = jumped()
    expect(mapRows(set, (r) => r)).toBe(set)
  })
})
