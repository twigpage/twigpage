import type { DateValue, Property } from '@twigpage/schema/api'
import { localDateTime, localInstant } from '@twigpage/schema/values'
import { asDate, type CellValue } from './values.ts'

/** Calendar days as `YYYY-MM-DD` in the browser's time zone. Weeks start on Monday. */
export type Day = string

const pad = (n: number): string => String(n).padStart(2, '0')

export const dayOf = (date: Date): Day => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
export const toDate = (day: Day): Date => {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number]
  return new Date(y, m - 1, d)
}
export const today = (): Day => dayOf(new Date())

export function addDays(day: Day, days: number): Day {
  const date = toDate(day)
  date.setDate(date.getDate() + days)
  return dayOf(date)
}

/** Whole days from `a` to `b`; safe across daylight saving changes. */
export function diffDays(a: Day, b: Day): number {
  const utc = (day: Day) => {
    const [y, m, d] = day.split('-').map(Number) as [number, number, number]
    return Date.UTC(y, m - 1, d)
  }
  return Math.round((utc(b) - utc(a)) / 86_400_000)
}

export function startOfWeek(day: Day): Day {
  const weekday = (toDate(day).getDay() + 6) % 7
  return addDays(day, -weekday)
}

export const startOfMonth = (day: Day): Day => `${day.slice(0, 7)}-01`

export function addMonths(day: Day, months: number): Day {
  const [y, m] = day.split('-').map(Number) as [number, number]
  const index = y * 12 + (m - 1) + months
  return `${Math.floor(index / 12)}-${pad((index % 12) + 1)}-01`
}

/** The weeks shown for a month: from the Monday before the first to the Sunday after the last day. */
export function monthGrid(month: Day): Day[][] {
  const first = startOfMonth(month)
  const last = addDays(addMonths(first, 1), -1)
  const weeks: Day[][] = []
  let cursor = startOfWeek(first)
  while (cursor <= last) {
    weeks.push(Array.from({ length: 7 }, (_, i) => addDays(cursor, i)))
    cursor = addDays(cursor, 7)
  }
  return weeks
}

/** The day a stored point falls on, where the person is. */
export const dayOfPoint = (point: string): Day => (point.length === 10 ? point : dayOf(new Date(localInstant(point))))

export interface Span {
  start: Day
  end: Day
}

/**
 * Where a row lies in time: from its date property, until the end of that date or the date of the end property.
 * Rows without a start lie nowhere.
 */
export function spanOf(values: Record<string, CellValue>, dateField: string, endField: string | null): Span | null {
  const start = asDate(values[dateField])
  if (!start) return null
  const endValue = endField && endField !== dateField ? asDate(values[endField]) : null
  const endPoint = endValue?.start ?? start.end ?? start.start
  const s = dayOfPoint(start.start)
  const e = dayOfPoint(endPoint)
  return e < s ? { start: s, end: s } : { start: s, end: e }
}

/** Moves a stored date by whole days and keeps its time of day. */
export function shiftPoint(point: string, days: number): string {
  if (point.length === 10) return addDays(point, days)
  const date = new Date(localInstant(point))
  date.setDate(date.getDate() + days)
  return localDateTime(dayOf(date), date.getHours(), date.getMinutes())
}

export function shiftValue(value: DateValue, days: number): DateValue {
  return { start: shiftPoint(value.start, days), end: value.end ? shiftPoint(value.end, days) : null }
}

/** Sets the day of a point and keeps its time. */
export function withDay(point: string, day: Day): string {
  return shiftPoint(point, diffDays(dayOfPoint(point), day))
}

export interface Placed<T> {
  item: T
  /** Columns within the week, 0 to 6. */
  from: number
  to: number
  lane: number
  /** The entry goes on before or after this week. */
  continuesBefore: boolean
  continuesAfter: boolean
}

/**
 * Places entries of one week into lanes, so that bars over several days never overlap. Longer entries first, like
 * calendars usually do.
 */
export function layoutWeek<T>(week: Day[], items: { item: T; span: Span }[]): Placed<T>[] {
  const first = week[0]!
  const last = week[week.length - 1]!
  const inWeek = items
    .filter(({ span }) => span.end >= first && span.start <= last)
    .sort(
      (a, b) =>
        a.span.start.localeCompare(b.span.start) ||
        diffDays(b.span.start, b.span.end) - diffDays(a.span.start, a.span.end),
    )
  const lanes: number[][] = []
  return inWeek.map(({ item, span }) => {
    const from = Math.max(0, diffDays(first, span.start))
    const to = Math.min(week.length - 1, diffDays(first, span.end))
    let lane = lanes.findIndex((used) => used.every((col) => col < from || col > to))
    if (lane === -1) {
      lane = lanes.length
      lanes.push([])
    }
    for (let col = from; col <= to; col++) lanes[lane]!.push(col)
    return { item, from, to, lane, continuesBefore: span.start < first, continuesAfter: span.end > last }
  })
}

export const TIMELINE_ZOOM = { day: 48, week: 20, month: 6, quarter: 2.4, year: 0.8 } as const
export type Zoom = keyof typeof TIMELINE_ZOOM

/** Writes a moved or resized span back into the properties it came from. */
export function spanChange(
  values: Record<string, CellValue>,
  dateProp: Property,
  endProp: Property | null,
  next: Span,
): Record<string, DateValue> {
  const current = asDate(values[dateProp.id])
  const start = current ? withDay(current.start, next.start) : next.start
  if (endProp && endProp.id !== dateProp.id) {
    const end = asDate(values[endProp.id])
    return {
      [dateProp.id]: { start, end: current?.end ?? null },
      [endProp.id]: { start: end ? withDay(end.start, next.end) : next.end, end: null },
    }
  }
  const hasEnd = next.end !== next.start || Boolean(current?.end)
  const endPoint = current?.end ?? current?.start ?? next.end
  return { [dateProp.id]: { start, end: hasEnd ? withDay(endPoint, next.end) : null } }
}
