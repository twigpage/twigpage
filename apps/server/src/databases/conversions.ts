import type { PropertyDefinition, SelectOption, StatusOption } from '@twigpage/schema/api'
import { splitList } from '@twigpage/schema/csv'
import { parseBoolean, parseDate, parseNumber, parseUrl, validEmail, validPhone } from '@twigpage/schema/values'
import { shortId } from '../core/ids.ts'
import type { Prop } from './model.ts'
import { cut, MAX_LIST, MAX_TEXT, sameValue } from './values.ts'

/**
 * Changing the type or settings of a property. Every value is converted in JavaScript, so that the preview and the
 * change itself give the same result. Where no direct way exists, the value goes through its text form: whatever can
 * be shown as text can be read back by the target type (numbers and dates in German and English formats, options by
 * name, people by name or email, pages by title).
 */

export interface SourceRow {
  id: string
  title: string
  /** The actor may see the row: only those count in the preview. */
  visible: boolean
  value: unknown
  /** Linked page ids, for relations. */
  links: string[]
  rowNumber: number | null
  createdAt: Date
  updatedAt: Date
  createdBy: string | null
  updatedBy: string | null
}

export interface Lookup {
  users: Map<string, { name: string; email: string | null }>
  files: Map<string, string>
  /** Titles of pages the actor may see, for relation → text. */
  titles: Map<string, string>
  /** Pages of the target database by lower-case title, for text → relation. */
  pagesByTitle: Map<string, string>
}

export interface Converted {
  id: string
  /** New stored value; null removes it. Unused for relations. */
  value: unknown
  /** New links, when the target is a relation. */
  links: string[] | null
  /** Something of the old value could not be kept. */
  lost: boolean
  /** The stored value or the links differ from before. */
  changed: boolean
  /** The old value was not empty. */
  hadValue: boolean
}

export interface ConversionPlan {
  definition: PropertyDefinition
  results: Converted[]
}

type Result = { value: unknown; lost: boolean }
const keep = (value: unknown): Result => ({ value: empty(value) ? null : value, lost: false })
const lose = (value: unknown = null): Result => ({ value: empty(value) ? null : value, lost: true })

export const empty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  value === '' ||
  value === false ||
  (Array.isArray(value) && value.length === 0)

const COMPUTED = new Set(['rollup', 'unique_id', 'created_time', 'created_by', 'edited_time', 'edited_by'])
const OPTION_TYPES = new Set(['select', 'multi_select', 'status'])

/** Options of the target, with options of the source carried over and new ones created by name. */
export class OptionSet {
  readonly list: (SelectOption | StatusOption)[]
  readonly #status: boolean
  /** Ids by lower-case name; of options with the same name, the first. */
  readonly #byName = new Map<string, string>()
  constructor(definition: PropertyDefinition) {
    this.#status = definition.type === 'status'
    this.list =
      definition.type === 'select' || definition.type === 'multi_select' || definition.type === 'status'
        ? definition.config.options.map((option) => ({ ...option }))
        : []
    for (const option of this.list) this.#index(option)
  }
  #index({ id, name }: SelectOption): void {
    const key = name.toLowerCase()
    if (!this.#byName.has(key)) this.#byName.set(key, id)
  }
  #add(option: SelectOption | StatusOption): void {
    this.list.push(option)
    this.#index(option)
  }
  has(id: string): boolean {
    return this.list.some((option) => option.id === id)
  }
  /** Carries an option of the source over by id, or maps it onto an option with the same name. */
  carry(option: SelectOption | StatusOption): string | null {
    if (this.has(option.id)) return option.id
    const same = this.#byName.get(option.name.toLowerCase())
    if (same) return same
    if (this.list.length >= 1000) return null
    const group = 'group' in option ? option.group : 'todo'
    this.#add(this.#status ? { ...option, group } : { id: option.id, name: option.name, color: option.color })
    return option.id
  }
  byName(name: string): string | null {
    const clean = cut(name.trim(), 200)
    if (clean === '') return null
    const same = this.list.find((option) => option.name === clean)?.id ?? this.#byName.get(clean.toLowerCase())
    if (same) return same
    if (this.list.length >= 1000) return null
    let id = shortId()
    while (this.has(id)) id = shortId()
    this.#add(
      this.#status ? { id, name: clean, color: 'default', group: 'todo' } : { id, name: clean, color: 'default' },
    )
    return id
  }
  apply(definition: PropertyDefinition): PropertyDefinition {
    if (definition.type === 'status')
      return { ...definition, config: { ...definition.config, options: this.list as StatusOption[] } }
    if (definition.type === 'select' || definition.type === 'multi_select')
      return {
        ...definition,
        config: { ...definition.config, options: this.list.map(({ id, name, color }) => ({ id, name, color })) },
      }
    return definition
  }
}

const optionsOf = (definition: PropertyDefinition): (SelectOption | StatusOption)[] =>
  definition.type === 'select' || definition.type === 'multi_select' || definition.type === 'status'
    ? definition.config.options
    : []

const iso = (date: Date) => date.toISOString()

/** How a value looks as text, as people would type it. Null if it has no text form. */
export function asText(value: unknown, definition: PropertyDefinition, row: SourceRow, lookup: Lookup): string | null {
  const names = (ids: unknown, map: (id: string) => string | undefined) =>
    Array.isArray(ids)
      ? ids
          .map((id) => map(String(id)))
          .filter((name): name is string => !!name)
          .join(', ') || null
      : null
  switch (definition.type) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      return typeof value === 'string' && value !== '' ? value : null
    case 'number':
      return typeof value === 'number' ? String(value) : null
    case 'select':
    case 'status':
      return optionsOf(definition).find((option) => option.id === value)?.name ?? null
    case 'multi_select':
      return names(value, (id) => optionsOf(definition).find((option) => option.id === id)?.name)
    case 'date': {
      const date = value as { start?: string; end?: string | null } | null
      if (!date?.start) return null
      return date.end ? `${date.start} → ${date.end}` : date.start
    }
    case 'person':
      return names(value, (id) => lookup.users.get(id)?.name)
    case 'checkbox':
      return value === true ? 'Yes' : null
    case 'files':
      return names(value, (id) => lookup.files.get(id))
    case 'relation':
      return names(row.links, (id) => lookup.titles.get(id))
    case 'unique_id':
      return row.rowNumber === null ? null : `${definition.config.prefix}${row.rowNumber}`
    case 'created_time':
      return iso(row.createdAt)
    case 'edited_time':
      return iso(row.updatedAt)
    case 'created_by':
      return row.createdBy ? (lookup.users.get(row.createdBy)?.name ?? null) : null
    case 'edited_by':
      return row.updatedBy ? (lookup.users.get(row.updatedBy)?.name ?? null) : null
    case 'rollup':
      return null
  }
}

const peopleIndexes = new WeakMap<Lookup['users'], Map<string, string[]>>()

/** Ids by lower-case name and email. Thousands of cells are compared with the names of everybody. */
function peopleByText(users: Lookup['users']): Map<string, string[]> {
  let index = peopleIndexes.get(users)
  if (index) return index
  index = new Map()
  for (const [id, { name, email }] of users)
    for (const key of new Set([name.toLowerCase(), ...(email ? [email.toLowerCase()] : [])]))
      index.set(key, [...(index.get(key) ?? []), id])
  peopleIndexes.set(users, index)
  return index
}

/** Reads text as a value of the target type. */
export function fromText(text: string, target: PropertyDefinition, options: OptionSet, lookup: Lookup): Result {
  switch (target.type) {
    case 'text':
      return text.length > MAX_TEXT ? lose(cut(text, MAX_TEXT)) : keep(text)
    case 'number': {
      const n = parseNumber(text)
      return n === null ? lose() : keep(n)
    }
    case 'select':
    case 'status': {
      const id = options.byName(text)
      return id ? keep(id) : lose()
    }
    case 'multi_select': {
      const parts = splitList(text)
      const ids = [...new Set(parts.map((part) => options.byName(part)).filter((id): id is string => !!id))]
      return { value: ids.length ? ids.slice(0, MAX_LIST) : null, lost: ids.length < new Set(parts).size }
    }
    case 'date':
      return dateFromText(text, target)
    case 'person': {
      const parts = splitList(text)
      const ids: string[] = []
      for (const part of parts) {
        const id = peopleByText(lookup.users)
          .get(part.toLowerCase())
          ?.find((one) => !ids.includes(one))
        if (id) ids.push(id)
      }
      const kept = target.config.single ? ids.slice(0, 1) : ids
      return { value: kept.length ? kept : null, lost: kept.length < parts.length }
    }
    case 'checkbox': {
      const checked = parseBoolean(text)
      return checked === null ? lose() : keep(checked || null)
    }
    case 'url': {
      const url = parseUrl(text)
      return url ? keep(url) : lose()
    }
    case 'email':
      return validEmail(text.trim()) ? keep(text.trim()) : lose()
    case 'phone':
      return validPhone(text.trim()) ? keep(text.trim()) : lose()
    case 'relation': {
      const parts = splitList(text)
      const ids = [
        ...new Set(parts.map((part) => lookup.pagesByTitle.get(part.toLowerCase())).filter((id): id is string => !!id)),
      ]
      const kept = target.config.single ? ids.slice(0, 1) : ids
      return { value: kept, lost: kept.length < parts.length }
    }
    default:
      return lose()
  }
}

function dateFromText(text: string, target: Extract<PropertyDefinition, { type: 'date' }>): Result {
  const parsed = parseDate(text)
  if (!parsed) return lose()
  return fitDate(parsed.value, target)
}

/** Drops what the target cannot hold: the time without `withTime`, the end without `withEnd`. */
function fitDate(
  value: { start: string; end: string | null },
  target: Extract<PropertyDefinition, { type: 'date' }>,
): Result {
  let lost = false
  let { start, end } = value
  if (!target.config.withTime) {
    if (start.length > 10 || (end && end.length > 10)) lost = true
    start = start.slice(0, 10)
    end = end ? end.slice(0, 10) : null
  }
  if (end && !target.config.withEnd) {
    lost = true
    end = null
  }
  return { value: { start, end }, lost }
}

/** Converts one value. Returns the new value (links for relations) and whether something was lost. */
function convertOne(
  from: PropertyDefinition,
  to: PropertyDefinition,
  row: SourceRow,
  options: OptionSet,
  lookup: Lookup,
): Result {
  const value = row.value
  const sourceEmpty = from.type === 'relation' ? row.links.length === 0 : empty(value)
  if (COMPUTED.has(to.type)) return sourceEmpty ? keep(null) : lose()
  switch (from.type) {
    case 'unique_id':
      if (to.type === 'number') return keep(row.rowNumber)
      break
    case 'created_time':
    case 'edited_time':
      if (to.type === 'date') {
        const at = iso(from.type === 'created_time' ? row.createdAt : row.updatedAt)
        return keep({ start: to.config.withTime ? at : at.slice(0, 10), end: null })
      }
      break
    case 'created_by':
    case 'edited_by':
      if (to.type === 'person') {
        const id = from.type === 'created_by' ? row.createdBy : row.updatedBy
        return keep(id ? [id] : null)
      }
      break
    case 'rollup':
      return keep(null)
  }
  if (sourceEmpty) return keep(null)

  if (OPTION_TYPES.has(from.type) && OPTION_TYPES.has(to.type)) {
    const sourceIds = Array.isArray(value) ? (value as string[]) : [value as string]
    const ids: string[] = []
    let lost = false
    for (const id of sourceIds) {
      const option = optionsOf(from).find((o) => o.id === id)
      // On a change of settings, options that are gone stay gone; on a change of type they are carried over.
      const mapped = from.type === to.type ? (options.has(id) ? id : null) : option ? options.carry(option) : null
      if (mapped && !ids.includes(mapped)) ids.push(mapped)
      else if (!mapped) lost = true
    }
    if (to.type === 'multi_select') return { value: ids.length ? ids : null, lost }
    return { value: ids[0] ?? null, lost: lost || ids.length > 1 }
  }

  if (from.type === to.type) {
    switch (to.type) {
      case 'date':
        return fitDate(value as { start: string; end: string | null }, to)
      case 'person': {
        const ids = value as string[]
        return to.config.single && ids.length > 1 ? lose(ids.slice(0, 1)) : keep(ids)
      }
      case 'relation': {
        if (from.type !== 'relation') break
        if (from.config.databaseId !== to.config.databaseId) return lose([])
        return to.config.single && row.links.length > 1 ? lose(row.links.slice(-1)) : keep(row.links)
      }
      default:
        return keep(value)
    }
  }

  if (from.type === 'number' && to.type === 'checkbox') return keep((value as number) !== 0 || null)
  if (from.type === 'checkbox' && to.type === 'number') return keep(value === true ? 1 : null)
  if (to.type === 'files') return lose()

  const text = asText(value, from, row, lookup)
  if (text === null) return lose(to.type === 'relation' ? [] : null)
  const result = fromText(text, to, options, lookup)
  // Links to pages the actor may not see have no title here and cannot be carried over.
  if (from.type === 'relation' && row.links.some((id) => !lookup.titles.has(id))) result.lost = true
  return result
}

/**
 * Converts all rows of a property to a new definition. Options that the conversion needs are added to the returned
 * definition. `rows` are all rows of the database, including those in the trash, so that a restored row fits too.
 */
export function convert(
  prop: Prop,
  target: PropertyDefinition,
  rows: readonly SourceRow[],
  lookup: Lookup,
): ConversionPlan {
  const options = new OptionSet(target)
  // On a change between option types, all options come along in their order, used or not.
  if (OPTION_TYPES.has(prop.def.type) && OPTION_TYPES.has(target.type) && prop.def.type !== target.type)
    for (const option of optionsOf(prop.def)) options.carry(option)
  const results: Converted[] = rows.map((row) => {
    const result = convertOne(prop.def, target, row, options, lookup)
    const hadValue = prop.def.type === 'relation' ? row.links.length > 0 : !empty(row.value)
    if (target.type === 'relation') {
      const links = Array.isArray(result.value) ? (result.value as string[]) : []
      const before = prop.def.type === 'relation' ? row.links : []
      return {
        id: row.id,
        value: null,
        links,
        lost: result.lost,
        changed: !sameValue(before, links) || !empty(row.value),
        hadValue,
      }
    }
    const value = empty(result.value) ? null : result.value
    return {
      id: row.id,
      value,
      links: null,
      lost: result.lost,
      changed: !sameValue(row.value ?? null, value) || (prop.def.type === 'relation' && row.links.length > 0),
      hadValue,
    }
  })
  return { definition: options.apply(target), results }
}

export const sourceIsComputed = (prop: Prop): boolean => COMPUTED.has(prop.def.type)
