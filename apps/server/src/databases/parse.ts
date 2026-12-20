import type { DateValue } from '@twigpage/schema/api'

/**
 * Reading values that people typed, for type conversions and CSV imports. German and English formats are accepted.
 *
 * Numbers: a single `,` or `.` is always the decimal mark (`1,5` and `1.5` are both 1.5). Several of the same mark are
 * thousands separators (`1.234.567`, `1,234,567`). With both marks, the last one is the decimal mark (`1.234,56`,
 * `1,234.56`). Spaces, apostrophes, currency signs and a trailing `%` are ignored.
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
    if (rest.length > 0 || fraction === undefined || !groupedOk(whole!, group)) return null
    normalized = `${whole!.replaceAll(group, '')}.${fraction}`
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

const MONTHS: Record<string, number> = {}
const monthNames: [number, string[]][] = [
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
]
for (const [month, names] of monthNames) for (const name of names) MONTHS[name] = month

const pad = (n: number, width = 2) => String(n).padStart(width, '0')

export function validDay(year: number, month: number, day: number): boolean {
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

const fullYear = (text: string): number => {
  const year = Number(text)
  return text.length === 2 ? (year < 70 ? 2000 + year : 1900 + year) : year
}

interface ParsedPoint {
  value: string
  hasTime: boolean
}

function parseTime(text: string | undefined): { h: number; m: number; s: number } | null | undefined {
  if (text === undefined || text === '') return undefined
  const match = /^(\d{1,2})[:.](\d{2})(?::(\d{2}))?\s*(uhr|am|pm)?$/i.exec(text.trim())
  if (!match) return null
  let h = Number(match[1])
  const suffix = match[4]?.toLowerCase()
  if (suffix === 'pm' && h < 12) h += 12
  if (suffix === 'am' && h === 12) h = 0
  const m = Number(match[2])
  const s = Number(match[3] ?? 0)
  return h < 24 && m < 60 && s < 60 ? { h, m, s } : null
}

function point(year: number, month: number, day: number, timeText?: string): ParsedPoint | null {
  if (!validDay(year, month, day)) return null
  const time = parseTime(timeText)
  if (time === null) return null
  const date = `${year}-${pad(month)}-${pad(day)}`
  if (!time) return { value: date, hasTime: false }
  // Without a zone in the text, times are read as UTC: a conversion has no time zone of its own.
  return { value: `${date}T${pad(time.h)}:${pad(time.m)}:${pad(time.s)}Z`, hasTime: true }
}

function parsePoint(raw: string): ParsedPoint | null {
  const text = raw.trim()
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (match) return point(Number(match[1]), Number(match[2]), Number(match[3]))
  match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)(Z|[+-]\d{2}:?\d{2})?$/.exec(text)
  if (match) {
    if (!validDay(Number(match[1]), Number(match[2]), Number(match[3]))) return null
    const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}${match[5] ? match[5].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2') : 'Z'}`
    return Number.isNaN(Date.parse(iso)) ? null : { value: iso, hasTime: true }
  }
  // 31.01.2030, 31.1.30, optionally with a time
  match = /^(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{4}|\d{2})(?:,?\s+(.+))?$/.exec(text)
  if (match) return point(fullYear(match[3]!), Number(match[2]), Number(match[1]), match[4])
  // 1/31/2030 (English) or 31/1/2030 when the first number cannot be a month
  match = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?:,?\s+(.+))?$/.exec(text)
  if (match) {
    const [a, b] = [Number(match[1]), Number(match[2])]
    const [month, day] = a > 12 ? [b, a] : [a, b]
    return point(fullYear(match[3]!), month, day, match[4])
  }
  // 31 January 2030, 31. Januar 2030
  match = /^(\d{1,2})\.?\s+([a-zäéû]+)\.?,?\s+(\d{4})(?:,?\s+(.+))?$/i.exec(text)
  if (match) {
    const month = MONTHS[match[2]!.toLowerCase()]
    return month ? point(Number(match[3]), month, Number(match[1]), match[4]) : null
  }
  // January 31, 2030
  match = /^([a-zäéû]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:,?\s+(.+))?$/i.exec(text)
  if (match) {
    const month = MONTHS[match[1]!.toLowerCase()]
    return month ? point(Number(match[3]), month, Number(match[2]), match[4]) : null
  }
  return null
}

/** A date, a date with time, or a range of them separated by `→`, ` – `, ` - `, ` to ` or ` bis `. */
export function parseDate(text: string): { value: DateValue; hasTime: boolean } | null {
  const parts = text.trim().split(/\s*→\s*|\s+[–-]\s+|\s+(?:to|bis)\s+/i)
  if (parts.length > 2 || parts[0] === '') return null
  const start = parsePoint(parts[0]!)
  if (!start) return null
  const end = parts[1] === undefined ? null : parsePoint(parts[1])
  if (parts[1] !== undefined && !end) return null
  if (end && compareDates(start.value, end.value) > 0) return null
  return { value: { start: start.value, end: end?.value ?? null }, hasTime: start.hasTime || !!end?.hasTime }
}

/** Compares two stored date values by their instant; a date alone counts as midnight UTC. */
export function compareDates(a: string, b: string): number {
  const time = (v: string) => Date.parse(v.length === 10 ? `${v}T00:00:00Z` : v)
  return time(a) - time(b)
}

const TRUE = new Set(['true', 'yes', 'ja', 'y', 'j', 'x', '1', '✓', '✔', '☑', 'checked', 'wahr', 'on', 'done'])
const FALSE = new Set(['false', 'no', 'nein', 'n', '0', '', '☐', 'unchecked', 'falsch', 'off', '-'])
export function parseBoolean(text: string): boolean | null {
  const s = text.trim().toLowerCase()
  if (TRUE.has(s)) return true
  if (FALSE.has(s)) return false
  return null
}

/** Schemes that cannot run code in a browser. */
const URL_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:', 'ftp:', 'sftp:'])
export const MAX_URL = 2048

/** Checks a URL for storage: absolute, with a harmless scheme, without spaces or control characters. */
export function validUrl(text: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
  if (text.length > MAX_URL || /[\s\u0000-\u001f\u007f]/.test(text)) return false
  try {
    return URL_SCHEMES.has(new URL(text).protocol)
  } catch {
    return false
  }
}

/** Like `validUrl`, but accepts `example.com/path` as an https address, for imports and conversions. */
export function parseUrl(text: string): string | null {
  const s = text.trim()
  if (validUrl(s)) return s
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(s) && validUrl(`https://${s}`)) return `https://${s}`
  return null
}

export const MAX_EMAIL = 320
export const validEmail = (text: string): boolean =>
  text.length <= MAX_EMAIL && /^[^\s@<>()",;:]+@[^\s@<>()",;:.]+(\.[^\s@<>()",;:.]+)+$/.test(text)

export const MAX_PHONE = 50
export const validPhone = (text: string): boolean =>
  text.length <= MAX_PHONE && /^\+?[0-9 ()./-]+$/.test(text) && (text.match(/\d/g)?.length ?? 0) >= 3

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/

/** A stored date point: `2030-01-31`, or a date-time with offset. */
export function validDatePoint(text: string): { ok: boolean; hasTime: boolean } {
  if (DATE_ONLY.test(text)) {
    const [y, m, d] = text.split('-').map(Number)
    return { ok: validDay(y!, m!, d!), hasTime: false }
  }
  if (DATE_TIME.test(text)) {
    const [y, m, d] = text.slice(0, 10).split('-').map(Number)
    return { ok: validDay(y!, m!, d!) && !Number.isNaN(Date.parse(text)), hasTime: true }
  }
  return { ok: false, hasTime: false }
}
