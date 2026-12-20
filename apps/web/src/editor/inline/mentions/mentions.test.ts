import { describe, expect, it, vi } from 'vitest'
import { createBatcher } from './api.ts'
import { formatMentionRange, isoDate, parseMentionDate, suggestDates } from './dates.ts'

const TODAY = new Date(2030, 0, 31)

describe('date suggestions', () => {
  it('offers today and tomorrow for an empty query', () => {
    expect(suggestDates('', TODAY)).toEqual(['2030-01-31', '2030-02-01'])
  })

  it('understands keywords in both languages, also when only started', () => {
    expect(suggestDates('heute', TODAY)).toEqual(['2030-01-31'])
    expect(suggestDates('today', TODAY)).toEqual(['2030-01-31'])
    expect(suggestDates('morgen', TODAY)).toEqual(['2030-02-01'])
    expect(suggestDates('tom', TODAY)).toEqual(['2030-02-01'])
    expect(suggestDates('gestern', TODAY)).toEqual(['2030-01-30'])
  })

  it('reads written dates in ISO, German and US order', () => {
    expect(suggestDates('2030-3-5', TODAY)).toEqual(['2030-03-05'])
    expect(suggestDates('5.3.2030', TODAY)).toEqual(['2030-03-05'])
    expect(suggestDates('3/5/2030', TODAY)).toEqual(['2030-03-05'])
  })

  it('ignores impossible dates and other words', () => {
    expect(suggestDates('31.02.2030', TODAY)).toEqual([])
    expect(suggestDates('anna', TODAY)).toEqual([])
  })

  it('keeps plain dates on the local calendar day', () => {
    expect(isoDate(parseMentionDate('2030-12-31')!)).toBe('2030-12-31')
    expect(parseMentionDate('2030-13-01')).toBeNull()
    expect(parseMentionDate('')).toBeNull()
  })

  it('formats ranges with both ends', () => {
    const text = formatMentionRange('2030-01-02', '2030-01-05', 'en-US')
    expect(text).toContain('Jan')
    expect(text).toMatch(/2.*5/)
  })
})

describe('name batching', () => {
  it('loads all ids asked for in one tick with one request', async () => {
    const load = vi.fn(
      async (ids: string[]) => new Map(ids.filter((id) => id !== 'gone').map((id) => [id, id.toUpperCase()])),
    )
    const get = createBatcher(load)
    const results = await Promise.all([get('a'), get('b'), get('a'), get('gone')])
    expect(results).toEqual(['A', 'B', 'A', null])
    expect(load).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledWith(['a', 'b', 'gone'])
  })

  it('splits large batches and passes errors to the waiting callers', async () => {
    const load = vi.fn(async (ids: string[]) => {
      if (ids.includes('c')) throw new Error('offline')
      return new Map(ids.map((id) => [id, id]))
    })
    const get = createBatcher(load, 2)
    const results = await Promise.allSettled([get('a'), get('b'), get('c')])
    expect(load).toHaveBeenCalledTimes(2)
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected'])
  })
})
