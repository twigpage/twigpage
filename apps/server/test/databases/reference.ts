import type { Filter, FilterCondition, Property, Row } from '@twigpage/schema/api'

/**
 * A plain JavaScript version of the filter semantics documented in `src/databases/filter.ts`, written independently
 * of the SQL, to check the SQL against. Works on rows as the API returns them.
 */

export interface RefContext {
  properties: Property[]
  me: string
  timeZone: string
  now: Date
}

const pad = (n: number) => String(n).padStart(2, '0')

export function dayInZone(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(instant)
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value)
  return `${get('year')}-${pad(get('month'))}-${pad(get('day'))}`
}

function shift(day: string, { days = 0, months = 0 }: { days?: number; months?: number }): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number]
  if (months) {
    const total = y * 12 + m - 1 + months
    const ny = Math.floor(total / 12)
    const nm = (total % 12) + 1
    const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate()
    return `${ny}-${pad(nm)}-${pad(Math.min(d, last))}`
  }
  const date = new Date(Date.UTC(y, m - 1, d + days))
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

const monday = (day: string) => {
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay()
  return shift(day, { days: -((weekday + 6) % 7) })
}

function relative(value: string, today: string, timeZone: string): string | null {
  const v = value.toLowerCase()
  const table: Record<string, () => string> = {
    today: () => today,
    yesterday: () => shift(today, { days: -1 }),
    tomorrow: () => shift(today, { days: 1 }),
    start_of_week: () => monday(today),
    end_of_week: () => shift(monday(today), { days: 6 }),
    start_of_month: () => `${today.slice(0, 8)}01`,
    end_of_month: () => shift(shift(`${today.slice(0, 8)}01`, { months: 1 }), { days: -1 }),
    start_of_year: () => `${today.slice(0, 4)}-01-01`,
    end_of_year: () => `${today.slice(0, 4)}-12-31`,
  }
  if (table[v]) return table[v]()
  const m = /^([+-])(\d+)([dwmy])$/.exec(v)
  if (m) {
    const n = Number(m[2]) * (m[1] === '-' ? -1 : 1)
    if (m[3] === 'd') return shift(today, { days: n })
    if (m[3] === 'w') return shift(today, { days: 7 * n })
    if (m[3] === 'm') return shift(today, { months: n })
    return shift(today, { months: 12 * n })
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  if (/T/.test(value)) return dayInZone(new Date(value), timeZone)
  return null
}

function range(name: string, today: string): [string, string] {
  switch (name) {
    case 'today':
      return [today, today]
    case 'this_week':
      return [monday(today), shift(monday(today), { days: 6 })]
    case 'this_month':
      return [`${today.slice(0, 8)}01`, shift(shift(`${today.slice(0, 8)}01`, { months: 1 }), { days: -1 })]
    case 'this_year':
      return [`${today.slice(0, 4)}-01-01`, `${today.slice(0, 4)}-12-31`]
    default: {
      const m = /^(past|next)_(\d+)d$/.exec(name)!
      const n = Number(m[2])
      return m[1] === 'past' ? [shift(today, { days: -n }), today] : [today, shift(today, { days: n })]
    }
  }
}

type Value = Row['properties'][string]

function fieldValue(row: Row, field: string): { type: string; value: Value; prop: Property | null } {
  if (field === 'title') return { type: 'title', value: row.title, prop: null }
  return { type: '', value: row.properties[field] ?? null, prop: null }
}

/** Null: the condition is left out. */
function condition(c: FilterCondition, row: Row, ctx: RefContext): boolean | null {
  const prop = ctx.properties.find((p) => p.id === c.field) ?? null
  const type = c.field === 'title' ? 'text' : prop!.type
  const { value } = fieldValue(row, c.field)
  const lower = (s: string) => s.toLowerCase()
  const isEmptyText = (v: Value) => typeof v !== 'string' || v === ''
  const list = (v: Value): string[] => (Array.isArray(v) ? (v as string[]) : [])
  const wanted = (): string[] =>
    (Array.isArray(c.value) ? c.value : [c.value as string]).flatMap((v) =>
      v === 'me' && type === 'person' ? [ctx.me] : [v],
    )

  if (c.operator === 'is_empty' || c.operator === 'is_not_empty') {
    let empty: boolean
    if (['text', 'url', 'email', 'phone'].includes(type)) empty = isEmptyText(value)
    else if (['multi_select', 'person', 'relation', 'files'].includes(type)) empty = list(value).length === 0
    else if (type === 'checkbox') empty = value !== true
    else empty = value === null || value === undefined || value === ''
    return c.operator === 'is_empty' ? empty : !empty
  }
  if (c.value === null || c.value === '' || (Array.isArray(c.value) && c.value.length === 0)) return null

  switch (type) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone': {
      const v = c.value as string
      const has = !isEmptyText(value)
      const x = has ? lower(value as string) : ''
      const results: Record<string, boolean> = {
        equals: has && x === lower(v),
        contains: has && x.includes(lower(v)),
        starts_with: has && x.startsWith(lower(v)),
        ends_with: has && x.endsWith(lower(v)),
      }
      if (c.operator === 'not_equals') return !results.equals
      if (c.operator === 'not_contains') return !results.contains
      return results[c.operator]!
    }
    case 'number': {
      const v = c.value as number
      const x = typeof value === 'number' ? value : null
      if (c.operator === 'not_equals') return x === null || x !== v
      if (x === null) return false
      return { equals: x === v, greater: x > v, greater_or_equal: x >= v, less: x < v, less_or_equal: x <= v }[
        c.operator as 'equals'
      ]
    }
    case 'select':
    case 'status': {
      const x = typeof value === 'string' ? value : null
      if (c.operator === 'in_group' || c.operator === 'not_in_group') {
        const options = (prop!.config as { options: { id: string; group: string }[] }).options
        const inGroup = x !== null && wanted().includes(options.find((o) => o.id === x)?.group ?? '')
        return c.operator === 'in_group' ? inGroup : !inGroup
      }
      const hit = x !== null && wanted().includes(x)
      return c.operator === 'equals' || c.operator === 'any_of' ? hit : !hit
    }
    case 'multi_select':
    case 'person':
    case 'relation': {
      const x = list(value)
      const w = wanted()
      const any = w.some((v) => x.includes(v))
      if (c.operator === 'all_of') return w.length > 0 && w.every((v) => x.includes(v))
      return c.operator === 'any_of' || c.operator === 'contains' ? any : !any
    }
    case 'checkbox':
      return c.operator === 'equals' ? (value === true) === c.value : (value === true) !== c.value
    case 'date': {
      const today = dayInZone(ctx.now, ctx.timeZone)
      const date = value as { start: string; end?: string | null } | null
      const start = (c.operator === 'ends_on_or_after' ? date?.end : null) ?? date?.start ?? null
      const day = start === null ? null : start.length === 10 ? start : dayInZone(new Date(start), ctx.timeZone)
      if (c.operator === 'within') {
        const [from, to] = range(c.value as string, today)
        return day !== null && day >= from && day <= to
      }
      const v = relative(c.value as string, today, ctx.timeZone)!
      if (c.operator === 'not_equals') return day === null || day !== v
      if (day === null) return false
      const op = c.operator
      if (op === 'equals' || op === 'on') return day === v
      if (op === 'before' || op === 'less') return day < v
      if (op === 'after' || op === 'greater') return day > v
      if (op === 'on_or_before' || op === 'less_or_equal') return day <= v
      return day >= v
    }
  }
  throw new Error(`reference: no rule for ${type} ${c.operator}`)
}

export function matches(filter: Filter | null, row: Row, ctx: RefContext): boolean {
  return evaluate(filter, row, ctx) ?? true
}

function evaluate(filter: Filter | null, row: Row, ctx: RefContext): boolean | null {
  if (!filter) return null
  if (filter.kind === 'condition') return condition(filter, row, ctx)
  const parts = filter.items.map((item) => evaluate(item, row, ctx)).filter((part): part is boolean => part !== null)
  if (parts.length === 0) return null
  return filter.kind === 'and' ? parts.every(Boolean) : parts.some(Boolean)
}
