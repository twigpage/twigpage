import { describe, expect, it } from 'vitest'
import { formatDate, relativeTime } from './time.ts'

const NOW = Date.UTC(2026, 0, 15, 12)
const MINUTE = 60_000
const say = (offset: number, language = 'en') =>
  relativeTime(NOW + offset, language, language === 'de' ? 'gerade eben' : 'just now', NOW)

describe('relativeTime', () => {
  it('says how long ago something happened', () => {
    expect(say(-30_000)).toBe('just now')
    expect(say(-MINUTE)).toBe('1 minute ago')
    expect(say(-51 * MINUTE, 'de')).toBe('vor 51 Minuten')
    expect(say(-3 * 60 * MINUTE)).toBe('3 hours ago')
    expect(say(-24 * 60 * MINUTE)).toBe('yesterday')
    expect(say(-400 * 24 * 60 * MINUTE)).toBe('last year')
  })

  it('never speaks of the future when the clock of the browser is slow', () => {
    for (const ahead of [1, 30_000, 51 * MINUTE, 26 * 60 * MINUTE, 400 * 24 * 60 * MINUTE]) {
      expect(say(ahead)).toBe('just now')
      expect(say(ahead, 'de')).toBe('gerade eben')
    }
  })
})

describe('formatDate', () => {
  const at = new Date(2026, 11, 20, 20, 15, 42)

  it('shows the day alone, or with the time of day', () => {
    expect(formatDate(at, 'en')).toBe('Dec 20, 2026')
    expect(formatDate(at, 'en', true)).toMatch(/^Dec 20, 2026, 8:15\sPM$/)
    expect(formatDate(at, 'de', true)).toBe('20.12.2026, 20:15')
  })

  it('shows the time to the second where the order of events matters', () => {
    expect(formatDate(at, 'en', 'seconds')).toMatch(/^Dec 20, 2026, 8:15:42\sPM$/)
    expect(formatDate(at, 'de', 'seconds')).toBe('20.12.2026, 20:15:42')
  })
})
