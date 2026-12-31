import { DateValue, Id, type PropertyValue } from '@twigpage/schema/api'
import {
  compareDates,
  MAX_EMAIL,
  MAX_PHONE,
  MAX_URL,
  validDatePoint,
  validEmail,
  validPhone,
  validUrl,
} from '@twigpage/schema/values'
import { badRequest } from '../core/errors.ts'
import type { Prop } from './model.ts'

/** Longer texts belong into the page body. */
export const MAX_TEXT = 10_000
export const MAX_TITLE = 2000
export const MAX_LIST = 1000

/** The first `max` characters. Never ends with half of an emoji, which cannot be stored. */
export const cut = (text: string, max: number): string =>
  text.length > max ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : text

const refuse = (prop: Prop, message: string) =>
  badRequest(`${prop.name}: ${message}`, { property: prop.id, type: prop.def.type })

function unknownOption(prop: Prop, value: string) {
  const options = 'options' in prop.def.config ? prop.def.config.options : []
  const names = options.map((option) => `${option.name} (${option.id})`).join(', ') || 'none'
  return refuse(prop, `"${value.slice(0, 100)}" is no option id. Options: ${names}.`)
}

/** Checks that a value is a list of distinct strings. Duplicates are removed, the order is kept. */
export function stringList(prop: Prop, value: unknown, check?: (item: string) => boolean): string[] {
  if (!Array.isArray(value)) throw refuse(prop, 'expected a list.')
  if (value.length > MAX_LIST) throw refuse(prop, `at most ${MAX_LIST} values.`)
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') throw refuse(prop, 'expected a list of strings.')
    if (check && !check(item)) throw refuse(prop, `"${item.slice(0, 100)}" is not a valid value.`)
    if (!out.includes(item)) out.push(item)
  }
  return out
}

export const isUuid = (value: string): boolean => Id.safeParse(value).success

/**
 * Checks and normalises a value that a client wants to store. Returns null for "empty". References to people, files
 * and pages are checked against the database afterwards, see `change.ts`.
 */
export function normalize(prop: Prop, value: PropertyValue): PropertyValue {
  if (value === null) return null
  const { def } = prop
  switch (def.type) {
    case 'text': {
      if (typeof value !== 'string') throw refuse(prop, 'expected text.')
      if (value.length > MAX_TEXT) throw refuse(prop, `at most ${MAX_TEXT} characters.`)
      return value === '' ? null : value
    }
    case 'url':
    case 'email':
    case 'phone': {
      if (typeof value !== 'string') throw refuse(prop, 'expected text.')
      const text = value.trim()
      if (text === '') return null
      const [ok, max] =
        def.type === 'url'
          ? [validUrl(text), MAX_URL]
          : def.type === 'email'
            ? [validEmail(text), MAX_EMAIL]
            : [validPhone(text), MAX_PHONE]
      if (!ok) throw refuse(prop, `not a valid ${def.type} (at most ${max} characters).`)
      return text
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw refuse(prop, 'expected a finite number.')
      return value
    }
    case 'checkbox': {
      if (typeof value !== 'boolean') throw refuse(prop, 'expected true or false.')
      // Unchecked is stored as "no value", so that both mean the same in filters.
      return value ? true : null
    }
    case 'select':
    case 'status': {
      if (typeof value !== 'string') throw refuse(prop, 'expected an option id.')
      if (!def.config.options.some((option) => option.id === value)) throw unknownOption(prop, value)
      return value
    }
    case 'multi_select': {
      const ids = stringList(prop, value)
      const unknown = ids.find((id) => !def.config.options.some((option) => option.id === id))
      if (unknown !== undefined) throw unknownOption(prop, unknown)
      return ids.length ? ids : null
    }
    case 'person': {
      const ids = stringList(prop, value, isUuid)
      if (def.config.single && ids.length > 1) throw refuse(prop, 'only one person.')
      return ids.length ? ids : null
    }
    case 'files':
    case 'relation': {
      const ids = stringList(prop, value, isUuid)
      if (def.type === 'relation' && def.config.single && ids.length > 1) throw refuse(prop, 'only one page.')
      return ids.length ? ids : null
    }
    case 'date':
      return normalizeDate(prop, value)
    default:
      throw refuse(prop, 'this property is computed and cannot be changed.')
  }
}

function normalizeDate(prop: Prop, value: PropertyValue): PropertyValue {
  if (prop.def.type !== 'date') throw new Error('not a date')
  const parsed = DateValue.safeParse(value)
  if (!parsed.success || typeof value !== 'object' || Array.isArray(value))
    throw refuse(prop, 'expected { start, end }.')
  const { start, end } = parsed.data
  const { withTime, withEnd } = prop.def.config
  for (const point of end === null ? [start] : [start, end]) {
    const check = validDatePoint(point)
    if (!check.ok)
      throw refuse(prop, `"${point.slice(0, 40)}" is not a date (YYYY-MM-DD or ISO date-time with offset).`)
    if (check.hasTime && !withTime) throw refuse(prop, 'this property takes days without a time, such as 2030-01-31.')
  }
  if (end !== null && !withEnd) throw refuse(prop, 'this property takes one day, without an end.')
  if (end !== null && compareDates(start, end) > 0) throw refuse(prop, 'the end is before the start.')
  return { start, end }
}

/** Applies `add` and `remove` to a stored list, keeping the order of what was there. */
export function applySetChange(current: unknown, add: readonly string[], remove: readonly string[]): string[] {
  const list = Array.isArray(current) ? current.filter((item): item is string => typeof item === 'string') : []
  const out = list.filter((item) => !remove.includes(item))
  for (const item of add) if (!out.includes(item) && !remove.includes(item)) out.push(item)
  return out
}

/** Equality of stored values, for "did anything change". */
export const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
