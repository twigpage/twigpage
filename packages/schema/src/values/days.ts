import type { DATE_RANGES } from '../api/databases.ts'
import { validDatePoint } from './dates.ts'

/**
 * Dates in filters. Everything works on calendar days in the time zone of the request: a value with a time counts on
 * the day it has in that zone. Weeks start on Monday.
 *
 * Relative values: `today`, `yesterday`, `tomorrow`, `+3d`, `-2w`, `+1m`, `-1y`, `start_of_week`, `end_of_week`,
 * `start_of_month`, `end_of_month`, `start_of_year`, `end_of_year`.
 */

const pad = (n: number) => String(n).padStart(2, '0')
const toDay = (date: Date) => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
const fromDay = (day: string) => new Date(`${day}T00:00:00Z`)

/** Throws a RangeError for an unknown zone. */
export function todayIn(timeZone: string, now = new Date()): string {
  return dayIn(now, timeZone)
}

function dayIn(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant)
  const get = (type: string) => parts.find((part) => part.type === type)!.value
  return `${get('year')}-${get('month')}-${get('day')}`
}

function addDays(day: string, days: number): string {
  const date = fromDay(day)
  date.setUTCDate(date.getUTCDate() + days)
  return toDay(date)
}

/** Adds months and keeps the day where possible: 31 January + 1 month = 28 or 29 February. */
function addMonths(day: string, months: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number]
  const index = y * 12 + (m - 1) + months
  const year = Math.floor(index / 12)
  const month = (index % 12) + 1
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return `${year}-${pad(month)}-${pad(Math.min(d, last))}`
}

function startOfWeek(day: string): string {
  const weekday = (fromDay(day).getUTCDay() + 6) % 7
  return addDays(day, -weekday)
}
const startOfMonth = (day: string) => `${day.slice(0, 7)}-01`
const startOfYear = (day: string) => `${day.slice(0, 4)}-01-01`

/** The relative dates with a name. The others are written like `+3d`. */
export const RELATIVE_DAYS = [
  'today',
  'yesterday',
  'tomorrow',
  'start_of_week',
  'end_of_week',
  'start_of_month',
  'end_of_month',
  'start_of_year',
  'end_of_year',
] as const

/** A date or relative date from a filter as a day, or null if it is neither. */
export function resolveDay(value: string, today: string, timeZone: string): string | null {
  const text = value.trim().toLowerCase()
  switch (text) {
    case 'today':
      return today
    case 'yesterday':
      return addDays(today, -1)
    case 'tomorrow':
      return addDays(today, 1)
    case 'start_of_week':
      return startOfWeek(today)
    case 'end_of_week':
      return addDays(startOfWeek(today), 6)
    case 'start_of_month':
      return startOfMonth(today)
    case 'end_of_month':
      return addDays(addMonths(startOfMonth(today), 1), -1)
    case 'start_of_year':
      return startOfYear(today)
    case 'end_of_year':
      return `${today.slice(0, 4)}-12-31`
  }
  const relative = /^([+-])(\d{1,4})([dwmy])$/.exec(text)
  if (relative) {
    const n = Number(relative[2]) * (relative[1] === '-' ? -1 : 1)
    const unit = relative[3]
    if (unit === 'd') return addDays(today, n)
    if (unit === 'w') return addDays(today, 7 * n)
    if (unit === 'm') return addMonths(today, n)
    return addMonths(today, 12 * n)
  }
  const point = validDatePoint(value)
  if (!point.ok) return null
  return point.hasTime ? dayIn(new Date(value), timeZone) : value
}

/** Whether a filter takes the text as a day. Today and the time zone change which day it is, never whether it is one. */
export const isDayValue = (value: string): boolean => resolveDay(value, '2000-01-01', 'UTC') !== null

export type DateRange = (typeof DATE_RANGES)[number]

/** First and last day of a range, both included. `past_7d` is the last seven days and today, `next_7d` likewise. */
export function rangeOf(range: DateRange, today: string): [string, string] {
  switch (range) {
    case 'today':
      return [today, today]
    case 'this_week':
      return [startOfWeek(today), addDays(startOfWeek(today), 6)]
    case 'this_month':
      return [startOfMonth(today), addDays(addMonths(startOfMonth(today), 1), -1)]
    case 'this_year':
      return [startOfYear(today), `${today.slice(0, 4)}-12-31`]
    case 'past_7d':
      return [addDays(today, -7), today]
    case 'past_30d':
      return [addDays(today, -30), today]
    case 'past_365d':
      return [addDays(today, -365), today]
    case 'next_7d':
      return [today, addDays(today, 7)]
    case 'next_30d':
      return [today, addDays(today, 30)]
    case 'next_365d':
      return [today, addDays(today, 365)]
  }
}
