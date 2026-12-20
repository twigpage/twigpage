import type { DateValue } from '@twigpage/schema/api'

/**
 * Reading values that people type or paste. German and English formats are accepted, like the server's import.
 *
 * Numbers: a single `,` or `.` is the decimal mark (`1,5` and `1.5` are both 1.5). Several of the same mark are
 * thousands separators (`1.234.567`). With both marks, the last one is the decimal mark (`1.234,56`, `1,234.56`).
 * Spaces, apostrophes, currency signs and a trailing `%` are ignored.
 */
export function parseNumber(text: string): number | null {
  let s = text
    .trim()
    .replace(/[\s  ']/g, '')
    .replace(/^[€$£]|[€$£%]$|^(EUR|USD|GBP)|(EUR|USD|GBP)$/gi, '')
    .replace(/^−/, '-')
  if (s === '') return null
  if (/^[+-]?\d+(\.\d+)?e[+-]?\d+$/i.test(s)) return finite(Number(s))
  if (!/^[+-]?[\d.,]+$/.test(s)) return null
  const sign = s.startsWith('-') ? -1 : 1
  s = s.replace(/^[+-]/, '')
  const dots = s.split('.').length - 1
  const commas = s.split(',').length - 1
  let normalized: string
  if (dots > 0 && commas > 0) {
    const decimal = s.lastIndexOf('.') > s.lastIndexOf(',') ? '.' : ','
    const group = decimal === '.' ? ',' : '.'
    const [whole, fraction, ...rest] = s.split(decimal)
    if (rest.length > 0 || fraction === undefined || !groupedOk(whole ?? '', group)) return null
    normalized = `${(whole ?? '').replaceAll(group, '')}.${fraction}`
  } else if (dots > 1 || commas > 1) {
    const group = dots > 1 ? '.' : ','
    if (!groupedOk(s, group)) return null
    normalized = s.replaceAll(group, '')
  } else {
    normalized = s.replace(',', '.')
  }
  if (!/^\d*\.?\d+$|^\d+\.$/.test(normalized)) return null
  return finite(sign * Number(normalized))
}

const groupedOk = (whole: string, group: string): boolean =>
  !whole.includes(group) || new RegExp(`^\\d{1,3}(\\${group}\\d{3})+$`).test(whole)
const finite = (n: number): number | null => (Number.isFinite(n) ? n : null)

const MONTHS = new Map<string, number>()
for (const [month, names] of [
  [1, ['january', 'jan', 'januar', 'jän']],
  [2, ['february', 'feb', 'februar']],
  [3, ['march', 'mar', 'märz', 'mär', 'mrz']],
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

export const pad = (n: number, width = 2): string => String(n).padStart(width, '0')

export function validDay(year: number, month: number, day: number): boolean {
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

const fullYear = (text: string): number => {
  const year = Number(text)
  return text.length === 2 ? (year < 70 ? 2000 + year : 1900 + year) : year
}

function parseTime(text: string | undefined): { h: number; m: number } | null | undefined {
  if (text === undefined || text.trim() === '') return undefined
  const match = /^(\d{1,2})[:.](\d{2})(?::\d{2})?\s*(uhr|am|pm)?$/i.exec(text.trim())
  if (!match) return null
  let h = Number(match[1])
  const suffix = match[3]?.toLowerCase()
  if (suffix === 'pm' && h < 12) h += 12
  if (suffix === 'am' && h === 12) h = 0
  const m = Number(match[2])
  return h < 24 && m < 60 ? { h, m } : null
}

/** Offset of the local time zone at that moment as `+01:00`. */
export function localOffset(date: Date): string {
  const minutes = -date.getTimezoneOffset()
  const sign = minutes < 0 ? '-' : '+'
  const abs = Math.abs(minutes)
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** A local date and time as stored value with the browser's offset. */
export function localDateTime(day: string, h: number, m: number): string {
  const [y, mo, d] = day.split('-').map(Number) as [number, number, number]
  return `${day}T${pad(h)}:${pad(m)}:00${localOffset(new Date(y, mo - 1, d, h, m))}`
}

interface Point {
  value: string
  hasTime: boolean
}

function point(year: number, month: number, day: number, timeText?: string): Point | null {
  if (!validDay(year, month, day)) return null
  const time = parseTime(timeText)
  if (time === null) return null
  const date = `${year}-${pad(month)}-${pad(day)}`
  // Typed times mean the time where the person is.
  return time ? { value: localDateTime(date, time.h, time.m), hasTime: true } : { value: date, hasTime: false }
}

function parsePoint(raw: string): Point | null {
  const text = raw.trim()
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (match) return point(Number(match[1]), Number(match[2]), Number(match[3]))
  match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)(Z|[+-]\d{2}:?\d{2})?$/.exec(text)
  if (match) {
    if (!match[5]) {
      const [h, m] = (match[4] ?? '').split(':').map(Number) as [number, number]
      return point(Number(match[1]), Number(match[2]), Number(match[3]), `${h}:${pad(m)}`)
    }
    const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}${match[5].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')}`
    return Number.isNaN(Date.parse(iso)) ? null : { value: iso, hasTime: true }
  }
  match = /^(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{4}|\d{2})(?:,?\s+(.+))?$/.exec(text)
  if (match) return point(fullYear(match[3] ?? ''), Number(match[2]), Number(match[1]), match[4])
  match = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?:,?\s+(.+))?$/.exec(text)
  if (match) {
    const [a, b] = [Number(match[1]), Number(match[2])]
    const [month, day] = a > 12 ? [b, a] : [a, b]
    return point(fullYear(match[3] ?? ''), month, day, match[4])
  }
  match = /^(\d{1,2})\.?\s+([a-zäé]+)\.?,?\s+(\d{4})(?:,?\s+(.+))?$/i.exec(text)
  if (match) {
    const month = MONTHS.get((match[2] ?? '').toLowerCase())
    return month ? point(Number(match[3]), month, Number(match[1]), match[4]) : null
  }
  match = /^([a-zäé]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:,?\s+(.+))?$/i.exec(text)
  if (match) {
    const month = MONTHS.get((match[1] ?? '').toLowerCase())
    return month ? point(Number(match[3]), month, Number(match[2]), match[4]) : null
  }
  return null
}

/** A date, a date with time, or a range separated by `→`, ` – `, ` - `, ` to ` or ` bis `. */
export function parseDate(text: string): { value: DateValue; hasTime: boolean } | null {
  const parts = text.trim().split(/\s*→\s*|\s+[–-]\s+|\s+(?:to|bis)\s+/i)
  if (parts.length > 2 || parts[0] === '') return null
  const start = parsePoint(parts[0] ?? '')
  if (!start) return null
  const end = parts[1] === undefined ? null : parsePoint(parts[1])
  if (parts[1] !== undefined && !end) return null
  if (end && instant(start.value) > instant(end.value)) return null
  return { value: { start: start.value, end: end?.value ?? null }, hasTime: start.hasTime || Boolean(end?.hasTime) }
}

/** A stored date point as milliseconds; a date alone counts as local midnight. */
export function instant(value: string): number {
  if (value.length === 10) {
    const [y, m, d] = value.split('-').map(Number) as [number, number, number]
    return new Date(y, m - 1, d).getTime()
  }
  return Date.parse(value)
}

const TRUE = new Set(['true', 'yes', 'ja', 'y', 'j', 'x', '1', '✓', '✔', '☑', 'checked', 'wahr', 'on', 'done'])
const FALSE = new Set(['false', 'no', 'nein', 'n', '0', '', '☐', 'unchecked', 'falsch', 'off', '-'])
export function parseBoolean(text: string): boolean | null {
  const s = text.trim().toLowerCase()
  if (TRUE.has(s)) return true
  if (FALSE.has(s)) return false
  return null
}

const URL_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:', 'ftp:', 'sftp:'])

/** Absolute URLs with a harmless scheme; `example.com/path` becomes an https address. */
export function parseUrl(text: string): string | null {
  const s = text.trim()
  const ok = (value: string) => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
    if (value.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(value)) return false
    try {
      return URL_SCHEMES.has(new URL(value).protocol)
    } catch {
      return false
    }
  }
  if (ok(s)) return s
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(s) && ok(`https://${s}`)) return `https://${s}`
  return null
}

export const validEmail = (text: string): boolean =>
  text.length <= 320 && /^[^\s@<>()",;:]+@[^\s@<>()",;:.]+(\.[^\s@<>()",;:.]+)+$/.test(text)

export const validPhone = (text: string): boolean =>
  text.length <= 50 && /^\+?[0-9 ()./-]+$/.test(text) && (text.match(/\d/g)?.length ?? 0) >= 3
