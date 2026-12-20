import { describe, expect, it } from 'vitest'
import { besideSide } from '../columns/dropBeside.ts'
import { MIN_SHARE, normaliseWidth, resizePair, shares } from '../columns/widths.ts'

describe('column widths', () => {
  it('moves only the border between two neighbours and keeps their sum', () => {
    const next = resizePair([1, 1, 1], 0, 60, 600)
    expect(next[0]).toBeCloseTo(1.3)
    expect(next[1]).toBeCloseTo(0.7)
    expect(next[2]).toBe(1)
    expect(next[0]! + next[1]!).toBeCloseTo(2)
  })

  it('never makes a column narrower than the minimum share', () => {
    const total = 3
    const next = resizePair([1, 1, 1], 0, -10_000, 600)
    expect(next[0]).toBeCloseTo(total * MIN_SHARE)
    expect(next[1]).toBeCloseTo(2 - total * MIN_SHARE)
  })

  it('ignores borders that do not exist and repairs broken values', () => {
    expect(resizePair([1, 1], 1, 50, 600)).toEqual([1, 1])
    expect(resizePair([1, 1], 0, 50, 0)).toEqual([1, 1])
    expect(normaliseWidth(-2)).toBe(1)
    expect(normaliseWidth('x')).toBe(1)
    expect(normaliseWidth(Number.NaN)).toBe(1)
    expect(shares([1, 3])).toEqual([25, 75])
  })
})

describe('dropping beside a block', () => {
  const rect = { left: 100, right: 700, width: 600 }
  it('takes only drops near the left or right edge', () => {
    expect(besideSide(rect, 110)).toBe('left')
    expect(besideSide(rect, 690)).toBe('right')
    expect(besideSide(rect, 400)).toBeNull()
  })
})
