import {
  type ChangeProperties,
  type DateValue,
  type Property,
  type PropertyDefinition,
  type PropertyType,
  type PropertyValue,
  type QueryResult,
  READ_ONLY_TYPES,
  type RollupValue,
  SET_TYPES,
  type SelectOption,
} from '@twigpage/schema/api'
import { instant, parseBoolean, parseDate, parseNumber, parseUrl, validEmail, validPhone } from './parse.ts'

export type Refs = Pick<QueryResult, 'pages' | 'users' | 'files'>
export const emptyRefs = (): Refs => ({ pages: {}, users: {}, files: {} })
export type CellValue = PropertyValue | RollupValue | undefined

export const isReadOnly = (type: PropertyType): boolean => READ_ONLY_TYPES.includes(type)
export const isSetType = (type: PropertyType): boolean => SET_TYPES.includes(type)

/** Type and settings of a property, without its name. */
export const definitionOf = (prop: Property): PropertyDefinition =>
  ({ type: prop.type, config: prop.config }) as PropertyDefinition

export const optionsOf = (prop: Property): readonly SelectOption[] =>
  prop.type === 'select' || prop.type === 'multi_select' || prop.type === 'status' ? prop.config.options : []

export function isEmpty(value: CellValue): boolean {
  if (value === null || value === undefined || value === '' || value === false) return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object' && 'kind' in value) {
    if (value.kind === 'list') return value.values.length === 0
    return value.value === null
  }
  return false
}

export const asList = (value: CellValue): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
export const asDate = (value: CellValue): DateValue | null =>
  value && typeof value === 'object' && !Array.isArray(value) && 'start' in value
    ? { start: value.start, end: value.end ?? null }
    : null

const CURRENCIES = { euro: 'EUR', dollar: 'USD', pound: 'GBP' } as const

export function formatNumber(
  value: number,
  config: { format: string; decimals: number | null },
  language: string,
): string {
  const digits = config.decimals ?? undefined
  const options: Intl.NumberFormatOptions = {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits ?? 6,
  }
  switch (config.format) {
    case 'integer':
      return new Intl.NumberFormat(language, { maximumFractionDigits: 0 }).format(value)
    case 'percent':
      return `${new Intl.NumberFormat(language, options).format(value)} %`
    case 'euro':
    case 'dollar':
    case 'pound':
      return new Intl.NumberFormat(language, {
        style: 'currency',
        currency: CURRENCIES[config.format],
        minimumFractionDigits: digits ?? 2,
        maximumFractionDigits: digits ?? 2,
      }).format(value)
    case 'bytes':
      return formatBytes(value, language)
    default:
      return new Intl.NumberFormat(language, options).format(value)
  }
}

function formatBytes(value: number, language: string): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let n = value
  let unit = 0
  while (Math.abs(n) >= 1024 && unit < units.length - 1) {
    n /= 1024
    unit++
  }
  return `${new Intl.NumberFormat(language, { maximumFractionDigits: unit ? 1 : 0 }).format(n)} ${units[unit]}`
}

const hasTime = (point: string) => point.length > 10

export function formatDatePoint(point: string, language: string, withTime = hasTime(point)): string {
  const date = new Date(instant(point))
  if (Number.isNaN(date.getTime())) return point
  return new Intl.DateTimeFormat(language, {
    dateStyle: 'medium',
    ...(withTime && hasTime(point) ? { timeStyle: 'short' } : {}),
  }).format(date)
}

export function formatDate(value: DateValue, language: string): string {
  const start = formatDatePoint(value.start, language)
  return value.end ? `${start} → ${formatDatePoint(value.end, language)}` : start
}

export interface TextContext {
  refs: Refs
  language: string
  /** Text for checked boxes and the like; plain `true`/`false` when copying. */
  yes?: string
  no?: string
}

/** A value as plain text: for copying, searching in the grid and compact displays. */
export function textOf(value: CellValue, prop: Property | null, ctx: TextContext): string {
  if (value === null || value === undefined) return prop?.type === 'checkbox' ? (ctx.no ?? 'false') : ''
  if (!prop) return typeof value === 'string' ? value : ''
  const names = (ids: string[], name: (id: string) => string | undefined) =>
    ids
      .map((id) => name(id) ?? '')
      .filter(Boolean)
      .join(', ')
  switch (prop.type) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      return typeof value === 'string' ? value : ''
    case 'number':
      return typeof value === 'number' ? formatNumber(value, prop.config, ctx.language) : ''
    case 'unique_id':
      return typeof value === 'number' ? `${prop.config.prefix}${value}` : ''
    case 'select':
    case 'status':
      return optionsOf(prop).find((o) => o.id === value)?.name ?? ''
    case 'multi_select':
      return names(asList(value), (id) => optionsOf(prop).find((o) => o.id === id)?.name)
    case 'date': {
      const date = asDate(value)
      return date ? formatDate(date, ctx.language) : ''
    }
    case 'person':
      return names(asList(value), (id) => ctx.refs.users[id]?.name)
    case 'created_by':
    case 'edited_by':
      return typeof value === 'string' ? (ctx.refs.users[value]?.name ?? '') : ''
    case 'created_time':
    case 'edited_time':
      return typeof value === 'string' ? formatDatePoint(value, ctx.language, true) : ''
    case 'checkbox':
      return value === true ? (ctx.yes ?? 'true') : (ctx.no ?? 'false')
    case 'files':
      return names(asList(value), (id) => ctx.refs.files[id]?.name)
    case 'relation':
      return names(asList(value), (id) => ctx.refs.pages[id]?.title)
    case 'rollup':
      return rollupText(value as RollupValue, ctx.language)
  }
}

export function rollupText(value: RollupValue, language: string): string {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return ''
  if (value.kind === 'number')
    return value.value === null ? '' : new Intl.NumberFormat(language, { maximumFractionDigits: 2 }).format(value.value)
  if (value.kind === 'date') return value.value ? formatDate(value.value, language) : ''
  return value.values
    .map((v) => {
      if (v === null) return ''
      if (Array.isArray(v)) return v.join(', ')
      if (typeof v === 'object') return formatDate(v, language)
      if (typeof v === 'boolean') return v ? '✓' : ''
      return String(v)
    })
    .filter(Boolean)
    .join(', ')
}

/** Lookups for pasted names that are not option names: people and related pages. */
export interface PasteLookup {
  user(name: string): string | null
  page(title: string): string | null
}

export type PasteResult =
  | { kind: 'change'; change: ChangeProperties; title?: undefined }
  | { kind: 'title'; title: string }
  | { kind: 'skip' }
  /** Option names that do not exist yet; the caller creates them and parses again. */
  | { kind: 'options'; names: string[] }

const splitList = (text: string) =>
  text
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter(Boolean)

function setChange(prop: Property, current: CellValue, next: string[]): ChangeProperties {
  const before = new Set(asList(current))
  const after = new Set(next)
  const add = [...after].filter((id) => !before.has(id))
  const remove = [...before].filter((id) => !after.has(id))
  return { add: add.length ? { [prop.id]: add } : {}, remove: remove.length ? { [prop.id]: remove } : {} }
}

const set = (prop: Property, value: PropertyValue): ChangeProperties => ({ set: { [prop.id]: value } })

/**
 * Turns pasted text into a change of one cell. Values that do not fit the type are skipped, so a paste never writes
 * nonsense; an empty text clears the cell.
 */
export function changeFromText(
  text: string,
  prop: Property | null,
  current: CellValue,
  lookup: PasteLookup,
): PasteResult {
  const value = text.trim()
  if (!prop) return { kind: 'title', title: text.replace(/\s*\n\s*/g, ' ').trim() }
  if (isReadOnly(prop.type)) return { kind: 'skip' }
  if (value === '') {
    if (isSetType(prop.type))
      return asList(current).length ? { kind: 'change', change: setChange(prop, current, []) } : { kind: 'skip' }
    return { kind: 'change', change: set(prop, prop.type === 'checkbox' ? false : null) }
  }
  switch (prop.type) {
    case 'text':
      return { kind: 'change', change: set(prop, text) }
    case 'number': {
      const n = parseNumber(value)
      return n === null ? { kind: 'skip' } : { kind: 'change', change: set(prop, n) }
    }
    case 'url': {
      const url = parseUrl(value)
      return url ? { kind: 'change', change: set(prop, url) } : { kind: 'skip' }
    }
    case 'email':
      return validEmail(value) ? { kind: 'change', change: set(prop, value) } : { kind: 'skip' }
    case 'phone':
      return validPhone(value) ? { kind: 'change', change: set(prop, value) } : { kind: 'skip' }
    case 'checkbox': {
      const b = parseBoolean(value)
      return b === null ? { kind: 'skip' } : { kind: 'change', change: set(prop, b) }
    }
    case 'date': {
      const date = parseDate(value)
      return date ? { kind: 'change', change: set(prop, date.value) } : { kind: 'skip' }
    }
    case 'select':
    case 'status': {
      const option = findOption(prop, value)
      if (option) return { kind: 'change', change: set(prop, option.id) }
      return prop.type === 'select' ? { kind: 'options', names: [value] } : { kind: 'skip' }
    }
    case 'multi_select': {
      const names = splitList(value)
      const missing = names.filter((name) => !findOption(prop, name))
      if (missing.length) return { kind: 'options', names: [...new Set(missing)] }
      return {
        kind: 'change',
        change: setChange(
          prop,
          current,
          names.map((name) => findOption(prop, name)!.id),
        ),
      }
    }
    case 'person':
    case 'relation': {
      const find = prop.type === 'person' ? lookup.user : lookup.page
      const ids = splitList(value)
        .map((name) => find(name))
        .filter((id): id is string => Boolean(id))
      if (!ids.length) return { kind: 'skip' }
      const limited =
        (prop.type === 'person' && prop.config.single) || (prop.type === 'relation' && prop.config.single)
          ? ids.slice(0, 1)
          : ids
      return { kind: 'change', change: setChange(prop, current, limited) }
    }
    default:
      return { kind: 'skip' }
  }
}

export const findOption = (prop: Property, name: string): SelectOption | undefined => {
  const lower = name.trim().toLowerCase()
  return optionsOf(prop).find((o) => o.name.toLowerCase() === lower)
}

/** Merges changes of the same row, so a pasted range becomes one request per row. */
export function mergeChanges(a: ChangeProperties, b: ChangeProperties): ChangeProperties {
  return {
    set: { ...a.set, ...b.set },
    add: { ...a.add, ...b.add },
    remove: { ...a.remove, ...b.remove },
  }
}

/** Applies a change to stored values, for optimistic display. */
export function applyChange(values: Record<string, CellValue>, change: ChangeProperties): Record<string, CellValue> {
  const next = { ...values }
  for (const [id, value] of Object.entries(change.set ?? {}))
    next[id] =
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? { start: value.start, end: value.end ?? null }
        : value
  for (const [id, ids] of Object.entries(change.add ?? {})) {
    const list = asList(next[id])
    next[id] = [...list, ...ids.filter((x) => !list.includes(x))]
  }
  for (const [id, ids] of Object.entries(change.remove ?? {}))
    next[id] = asList(next[id]).filter((x) => !ids.includes(x))
  return next
}

/** Option ids are short random strings, unique within the database. */
export function newOptionId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('')
}
