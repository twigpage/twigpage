import type { DateValue } from '../api/properties.ts'

/**
 * Date values as stored: a day `2030-01-31`, or a date-time with offset. Reading the many ways people write dates, in
 * German and English.
 */

const MONTHS = new Map<string, number>()
for (const [month, names] of [
  [1, ['january', 'jan', 'januar', 'jän', 'jänner']],
  [2, ['february', 'feb', 'februar']],
  [3, ['march', 'mar', 'märz', 'maerz', 'mär', 'mrz']],
  [4, ['april', 'apr']],
  [5, ['may', 'mai']],
  [6, ['june', 'jun', 'juni']],
  [7, ['july', 'jul', 'juli']],
  [8, ['august', 'aug']],
  [9, ['september', 'sep', 'sept']],
  [10, ['october', 'oct', 'oktober', 'okt']],
  [11, ['november', 'nov']],
  [12, ['december', 'dec', 'dezember', 'dez']],
] as [number, string[]][])
  for (const name of names) MONTHS.set(name, month)

const pad = (n: number, width = 2): string => String(n).padStart(width, '0')

export function validDay(year: number, month: number, day: number): boolean {
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/

/** A stored date point: `2030-01-31`, or a date-time with offset. */
export function validDatePoint(text: string): { ok: boolean; hasTime: boolean } {
  if (DATE_ONLY.test(text)) {
    const [y, m, d] = text.split('-').map(Number) as [number, number, number]
    return { ok: validDay(y, m, d), hasTime: false }
  }
  if (DATE_TIME.test(text)) {
    const [y, m, d] = text.slice(0, 10).split('-').map(Number) as [number, number, number]
    return { ok: validDay(y, m, d) && !Number.isNaN(Date.parse(text)), hasTime: true }
  }
  return { ok: false, hasTime: false }
}

/** Compares two stored date values by their instant; a date alone counts as midnight UTC, as the server checks it. */
export function compareDates(a: string, b: string): number {
  const time = (v: string) => Date.parse(v.length === 10 ? `${v}T00:00:00Z` : v)
  return time(a) - time(b)
}

/** Offset of the local time zone at that moment as `+01:00`. */
export function localOffset(date: Date): string {
  const minutes = -date.getTimezoneOffset()
  const sign = minutes < 0 ? '-' : '+'
  const abs = Math.abs(minutes)
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** A local date and time as stored value with the local offset. */
export function localDateTime(day: string, h: number, m: number, s = 0): string {
  const [y, mo, d] = day.split('-').map(Number) as [number, number, number]
  return `${day}T${pad(h)}:${pad(m)}:${pad(s)}${localOffset(new Date(y, mo - 1, d, h, m, s))}`
}

/** A stored date point as milliseconds; a date alone counts as local midnight. For showing dates where one is. */
export function localInstant(value: string): number {
  if (value.length === 10) {
    const [y, m, d] = value.split('-').map(Number) as [number, number, number]
    return new Date(y, m - 1, d).getTime()
  }
  return Date.parse(value)
}

/**
 * How to read a time written without a zone. `utc` where there is no time zone of one's own, as in a conversion or an
 * import on the server; `local` where a person types it, who means the time where they are.
 */
export type TimeZoneOfText = 'utc' | 'local'

const fullYear = (text: string): number => {
  const year = Number(text)
  return text.length === 2 ? (year < 70 ? 2000 + year : 1900 + year) : year
}

interface Time {
  h: number
  m: number
  s: number
  /** As it goes into the stored value. */
  text: string
}

function parseTime(text: string | undefined): Time | null | undefined {
  if (text === undefined || text === '') return undefined
  const match = /^(\d{1,2})[:.](\d{2})(?::(\d{2}))?\s*(uhr|am|pm)?$/i.exec(text.trim())
  if (!match) return null
  let h = Number(match[1])
  const suffix = match[4]?.toLowerCase()
  if (suffix === 'pm' && h < 12) h += 12
  if (suffix === 'am' && h === 12) h = 0
  const m = Number(match[2])
  const s = Number(match[3] ?? 0)
  return h < 24 && m < 60 && s < 60 ? { h, m, s, text: `${pad(h)}:${pad(m)}:${pad(s)}` } : null
}

interface ParsedPoint {
  value: string
  hasTime: boolean
}

function withTime(date: string, time: Time, zone: TimeZoneOfText): string {
  if (zone === 'utc') return `${date}T${time.text}Z`
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number]
  return `${date}T${time.text}${localOffset(new Date(y, mo - 1, d, time.h, time.m, time.s))}`
}

function point(zone: TimeZoneOfText, year: number, month: number, day: number, timeText?: string): ParsedPoint | null {
  if (!validDay(year, month, day)) return null
  const time = parseTime(timeText)
  if (time === null) return null
  const date = `${year}-${pad(month)}-${pad(day)}`
  return time ? { value: withTime(date, time, zone), hasTime: true } : { value: date, hasTime: false }
}

function parsePoint(raw: string, zone: TimeZoneOfText): ParsedPoint | null {
  const text = raw.trim()
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (match) return point(zone, Number(match[1]), Number(match[2]), Number(match[3]))
  match = /^(\d{4})-(\d{2})-(\d{2})[T ]((\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?)(Z|[+-]\d{2}:?\d{2})?$/.exec(text)
  if (match) {
    const [, y, mo, d, time = '', h, m, s, offset] = match
    if (!validDay(Number(y), Number(mo), Number(d))) return null
    const date = `${y}-${mo}-${d}`
    const iso = offset
      ? `${date}T${time}${offset.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')}`
      : withTime(
          date,
          { h: Number(h), m: Number(m), s: Number(s ?? 0), text: s || zone === 'utc' ? time : `${time}:00` },
          zone,
        )
    return Number.isNaN(Date.parse(iso)) ? null : { value: iso, hasTime: true }
  }
  // 31.01.2030, 31.1.30, optionally with a time
  match = /^(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{4}|\d{2})(?:,?\s+(.+))?$/.exec(text)
  if (match) return point(zone, fullYear(match[3] ?? ''), Number(match[2]), Number(match[1]), match[4])
  // 1/31/2030 (English) or 31/1/2030 when the first number cannot be a month
  match = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?:,?\s+(.+))?$/.exec(text)
  if (match) {
    const [a, b] = [Number(match[1]), Number(match[2])]
    const [month, day] = a > 12 ? [b, a] : [a, b]
    return point(zone, fullYear(match[3] ?? ''), month, day, match[4])
  }
  // 31 January 2030, 31. Januar 2030
  match = /^(\d{1,2})\.?\s+([a-zäéû]+)\.?,?\s+(\d{4})(?:,?\s+(.+))?$/i.exec(text)
  if (match) {
    const month = MONTHS.get((match[2] ?? '').toLowerCase())
    return month ? point(zone, Number(match[3]), month, Number(match[1]), match[4]) : null
  }
  // January 31, 2030
  match = /^([a-zäéû]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:,?\s+(.+))?$/i.exec(text)
  if (match) {
    const month = MONTHS.get((match[1] ?? '').toLowerCase())
    return month ? point(zone, Number(match[3]), month, Number(match[2]), match[4]) : null
  }
  return null
}

/** A date, a date with time, or a range of them separated by `→`, ` – `, ` - `, ` to ` or ` bis `. */
export function parseDate(text: string, zone: TimeZoneOfText = 'utc'): { value: DateValue; hasTime: boolean } | null {
  const parts = text.trim().split(/\s*→\s*|\s+[–-]\s+|\s+(?:to|bis)\s+/i)
  if (parts.length > 2 || parts[0] === '') return null
  const start = parsePoint(parts[0] ?? '', zone)
  if (!start) return null
  const end = parts[1] === undefined ? null : parsePoint(parts[1], zone)
  if (parts[1] !== undefined && !end) return null
  // The same order as the server checks before it stores the value.
  if (end && compareDates(start.value, end.value) > 0) return null
  return { value: { start: start.value, end: end?.value ?? null }, hasTime: start.hasTime || Boolean(end?.hasTime) }
}
