import { describe, expect, it } from 'vitest'
import { fitsMargin, layoutCards } from './layout.ts'

const slot = (id: string, anchor: number, height = 50) => ({ id, anchor, height })

describe('thread cards beside the text', () => {
  it('puts cards at their passages when there is room', () => {
    const tops = layoutCards([slot('a', 0), slot('b', 100), slot('c', 300)], null)
    expect([...tops]).toEqual([
      ['a', 0],
      ['b', 100],
      ['c', 300],
    ])
  })

  it('moves later cards down so that none overlap', () => {
    const tops = layoutCards([slot('a', 10), slot('b', 20), slot('c', 30)], null, 8)
    expect(tops.get('a')).toBe(10)
    expect(tops.get('b')).toBe(68)
    expect(tops.get('c')).toBe(126)
  })

  it('keeps the active card at its passage and moves earlier ones up', () => {
    const tops = layoutCards([slot('a', 100), slot('b', 110), slot('c', 120)], 'b', 10)
    expect(tops.get('b')).toBe(110)
    expect(tops.get('a')).toBe(50)
    expect(tops.get('c')).toBe(170)
  })

  it('falls back to laying out downwards when earlier cards would leave the top', () => {
    const tops = layoutCards([slot('a', 0), slot('b', 10)], 'b', 10)
    expect(tops.get('a')).toBe(0)
    expect(tops.get('b')).toBe(60)
  })

  it('needs room for a card and a gap beside the editor', () => {
    expect(fitsMargin(900, 1300)).toBe(true)
    expect(fitsMargin(900, 1100)).toBe(false)
  })
})
