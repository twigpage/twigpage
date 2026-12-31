import {
  type ChangeProperties,
  type Database,
  type Filter,
  type FilterCondition,
  type PickerUser,
  type Property,
  type QueryResult,
  READ_ONLY_TYPES,
  SET_TYPES,
  type Sort,
  STATUS_GROUPS,
} from '@twigpage/schema/api'
import { kindOf } from '@twigpage/schema/values'
import { type Session, ToolError } from './api.ts'
import { onlyId } from './define.ts'

/**
 * Models write property and option names; the API wants ids. Everything here accepts both and says precisely which
 * names exist when one does not fit.
 */

const norm = (text: string) => text.trim().toLowerCase()
const wrong = (message: string) => new ToolError('invalid_input', message)

/**
 * What a name or an id means: first the name as written, then in other letters, then the id. Several with one name are
 * refused; their ids tell them apart.
 */
function named<T extends { id: string; name: string }>(items: readonly T[], nameOrId: string, what: string) {
  const exact = items.filter((item) => item.name === nameOrId)
  const same = exact.length ? exact : items.filter((item) => norm(item.name) === norm(nameOrId))
  if (same.length > 1)
    throw wrong(
      `${what} called "${nameOrId}" exist ${same.length} times. Give one of these ids: ${same.map((item) => item.id).join(', ')}.`,
    )
  return same[0] ?? items.find((item) => item.id === nameOrId)
}

export function findProperty(database: Database, nameOrId: string): Property {
  const found = named(database.properties, nameOrId, 'Properties')
  if (found) return found
  throw wrong(
    `The database has no property "${nameOrId}". Properties: ${database.properties.map((p) => p.name).join(', ') || 'none'}; the field "title" is the title of the row.`,
  )
}

const isTitle = (database: Database, name: string) =>
  norm(name) === 'title' && !database.properties.some((p) => norm(p.name) === 'title')

const field = (database: Database, nameOrId: string): string =>
  isTitle(database, nameOrId) ? 'title' : findProperty(database, nameOrId).id

type Option = { id: string; name: string }
export function optionId(property: Property, nameOrId: string): string {
  const options = (property.config as { options?: Option[] }).options ?? []
  const found = named(options, nameOrId, `${property.name}: options`)
  if (found) return found.id
  throw wrong(
    `"${nameOrId}" is no option of ${property.name}. Options: ${options.map((o) => o.name).join(', ') || 'none'}.`,
  )
}

/**
 * People by id, `me`, or exact name. `anyone` also finds people whose account is disabled: they are still in the rows,
 * so one can look for them and remove them, but not give them something new.
 */
async function userIds(session: Session, values: readonly string[], who: 'active' | 'anyone'): Promise<string[]> {
  const out: string[] = []
  for (const value of values) {
    const id = norm(value) === 'me' ? session.actor.userId : onlyId(value)
    if (id) {
      out.push(id)
      continue
    }
    const called = who === 'anyone' ? await session.call<PickerUser[]>('GET', '/users', { query: { name: value } }) : []
    const users = called.length
      ? called
      : await session.call<PickerUser[]>('GET', '/users', { query: { query: value } })
    const matches = users.filter((user) => norm(user.name) === norm(value))
    if (matches.length === 1) {
      out.push(matches[0]!.id)
      continue
    }
    const people = (matches.length ? matches : users).slice(0, 10).map((user) => `${user.name} (${user.id})`)
    throw wrong(
      `${matches.length ? `Several people are called "${value}"` : `Nobody is called "${value}"`}. ${people.length ? `Give one of these ids: ${people.join(', ')}.` : 'Use list_users to find people and their ids.'}`,
    )
  }
  return out
}

/** Rows of the linked database by id, address or exact title. */
async function rowIds(session: Session, property: Property, values: readonly string[]): Promise<string[]> {
  const target = (property.config as { databaseId?: string }).databaseId
  const out: string[] = []
  for (const value of values) {
    const id = onlyId(value)
    if (id) {
      out.push(id)
      continue
    }
    const found = await session.call<QueryResult>('POST', `/databases/${target}/query`, {
      body: { filter: { kind: 'condition', field: 'title', operator: 'equals', value }, limit: 10 },
    })
    if (found.rows.length !== 1)
      throw wrong(
        found.rows.length
          ? `${property.name}: several rows are called "${value}". Give one of these ids: ${found.rows.map((row) => row.id).join(', ')}.`
          : `${property.name} links to rows of database ${target}, and none is called "${value}". query_database finds rows and their ids.`,
      )
    out.push(found.rows[0]!.id)
  }
  return out
}

const list = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String) : value === null || value === undefined ? [] : [String(value)]

const CHECKED: Record<string, boolean> = { true: true, yes: true, false: false, no: false }
function checked(property: Property, value: unknown): boolean {
  const found = CHECKED[norm(String(value))]
  if (found === undefined) throw wrong(`${property.name} is a checkbox: use true or false.`)
  return found
}

function numeric(property: Property, value: unknown): number {
  const prefix = (property.config as { prefix?: string }).prefix
  const text = String(value).trim()
  // Numbers of rows are shown with their prefix.
  const digits = prefix && norm(text).startsWith(`${norm(prefix)}-`) ? text.slice(prefix.length + 1) : text
  const number = digits === '' ? Number.NaN : Number(digits)
  // An infinite number has no form in JSON: it would arrive as no value at all.
  if (!Number.isFinite(number)) throw wrong(`${property.name} is a number, not "${text}".`)
  return number
}

/** Turns a value as a model writes it into the stored form of the property type. */
async function toStored(
  session: Session,
  property: Property,
  value: unknown,
  who: 'active' | 'anyone' = 'active',
): Promise<unknown> {
  if (value === null) return null
  switch (property.type) {
    case 'select':
    case 'status':
      return optionId(property, String(value))
    case 'multi_select':
      return list(value).map((v) => optionId(property, v))
    case 'person':
      return userIds(session, list(value), who)
    case 'relation':
      return rowIds(session, property, list(value))
    case 'files':
      return list(value).map((v) => {
        const id = onlyId(v)
        if (!id) throw wrong(`${property.name} holds files: give file ids or tp-file:<id>.`)
        return id
      })
    case 'checkbox':
      return checked(property, value)
    case 'number':
      return numeric(property, value)
    case 'date': {
      const [start, end = null, ...more] = list(value)
      if (!start || more.length) throw wrong(`${property.name} is a date: give one day, or a list of start and end.`)
      return { start, end }
    }
    default:
      return value
  }
}

export interface NamedChange {
  set?: Record<string, unknown> | undefined
  add?: Record<string, string[]> | undefined
  remove?: Record<string, string[]> | undefined
}

const twice = (property: Property, where: string) =>
  wrong(`${property.name} is given twice in "${where}", in different letters or as name and id. Give it once.`)

export async function toChange(session: Session, database: Database, input: NamedChange): Promise<ChangeProperties> {
  const change = {
    set: {} as Record<string, unknown>,
    add: {} as Record<string, string[]>,
    remove: {} as Record<string, string[]>,
  }
  for (const [name, value] of Object.entries(input.set ?? {})) {
    const property = findProperty(database, name)
    if (READ_ONLY_TYPES.includes(property.type))
      throw wrong(`${property.name} is computed by the server and cannot be changed.`)
    if (property.id in change.set) throw twice(property, 'set')
    change.set[property.id] = await toStored(session, property, value)
  }
  for (const kind of ['add', 'remove'] as const) {
    for (const [name, values] of Object.entries(input[kind] ?? {})) {
      const property = findProperty(database, name)
      if (!SET_TYPES.includes(property.type))
        throw wrong(
          `${kind} works for multi-select, person, files and relation properties; set ${property.name} with "set" instead.`,
        )
      if (property.id in change[kind]) throw twice(property, kind)
      const who = kind === 'remove' ? 'anyone' : 'active'
      change[kind][property.id] = (await toStored(session, property, values, who)) as string[]
    }
  }
  return change as ChangeProperties
}

// Filters and sorts ---------------------------------------------------------------------------------------------------

export interface NamedCondition {
  field: string
  operator: FilterCondition['operator']
  value?: string | number | boolean | string[] | null | undefined
}
export interface NamedGroup {
  match: 'all' | 'any'
  where: (NamedCondition | NamedGroup)[]
}

const NO_VALUE = ['is_empty', 'is_not_empty']
const GROUPS = ['in_group', 'not_in_group']

/** Groups of a status as models write them: `In progress`, `to-do`. */
function statusGroup(property: Property, value: string): string {
  const letters = (text: string) => text.toLowerCase().replaceAll(/[^a-z]/g, '')
  const found = STATUS_GROUPS.find((group) => letters(group) === letters(value))
  if (found) return found
  throw wrong(`"${value}" is no group of ${property.name}. Groups: ${STATUS_GROUPS.join(', ')}.`)
}

/** Null if the caller cannot see it: somebody may see a row and not its database. */
export const visibleDatabase = (session: Session, databaseId: string): Promise<Database | null> =>
  session.call<Database>('GET', `/databases/${databaseId}`).catch((error) => {
    if (error instanceof ToolError && error.code === 'not_found') return null
    throw error
  })

/** What a rollup shows are values of a property of the linked rows. Null if the caller cannot see that database. */
async function rolledUp(session: Session, database: Database, property: Property): Promise<Property | null> {
  if (property.type !== 'rollup') return property
  const { relationId, propertyId } = property.config
  const relation = database.properties.find((other) => other.id === relationId)
  if (relation?.type !== 'relation') return null
  const linked = await visibleDatabase(session, relation.config.databaseId)
  return linked?.properties.find((other) => other.id === propertyId) ?? null
}

type Value = NonNullable<NamedCondition['value']>

/** The value of a condition with ids instead of names. What does not fit the type is refused by the API. */
async function filterValue(
  session: Session,
  database: Database,
  property: Property,
  operator: string,
  value: Value,
): Promise<Value> {
  /** One value or a list, as it was given. */
  const each = async (convert: (values: string[]) => Promise<string[]> | string[]): Promise<Value> => {
    const converted = await convert(list(value))
    return Array.isArray(value) ? converted : converted[0]!
  }
  if (GROUPS.includes(operator)) return each((values) => values.map((v) => statusGroup(property, v)))
  switch (property.type) {
    case 'select':
    case 'status':
    case 'multi_select':
      return each((values) => values.map((v) => optionId(property, v)))
    case 'person':
    case 'created_by':
    case 'edited_by':
      return each((values) => userIds(session, values, 'anyone'))
    case 'relation':
      return each((values) => rowIds(session, property, values))
    case 'checkbox':
      return checked(property, value)
    case 'number':
    case 'unique_id':
      return numeric(property, value)
    case 'rollup': {
      const kind = kindOf(property)
      if (kind === 'number') return numeric(property, value)
      if (kind !== 'list') return value
      const target = await rolledUp(session, database, property)
      const withNames = ['select', 'status', 'multi_select', 'person', 'created_by', 'edited_by', 'relation']
      if (target && withNames.includes(target.type)) return filterValue(session, database, target, operator, value)
      // The list is compared as text, whatever its values are.
      return Array.isArray(value) ? value : String(value)
    }
    default:
      return typeof value === 'number' ? String(value) : value
  }
}

async function condition(session: Session, database: Database, input: NamedCondition): Promise<FilterCondition> {
  const property = isTitle(database, input.field) ? null : findProperty(database, input.field)
  const base = { kind: 'condition', field: property?.id ?? 'title', operator: input.operator } as const
  if (NO_VALUE.includes(input.operator)) return { ...base, value: null }
  // The API leaves out a condition without a value, as the app needs it while a person fills in a filter.
  const { value = null } = input
  if (value === null || value === '' || (Array.isArray(value) && value.length === 0))
    throw wrong(`${input.field}: ${input.operator} needs a value. For rows without a value use is_empty.`)
  if (!property) return { ...base, value: typeof value === 'number' ? String(value) : value }
  return { ...base, value: await filterValue(session, database, property, input.operator, value) }
}

export async function toFilter(session: Session, database: Database, group: NamedGroup): Promise<Filter> {
  const items: Filter[] = []
  for (const item of group.where)
    items.push('where' in item ? await toFilter(session, database, item) : await condition(session, database, item))
  return { kind: group.match === 'all' ? 'and' : 'or', items }
}

export const toSorts = (database: Database, sorts: readonly { field: string; direction: 'asc' | 'desc' }[]): Sort[] =>
  sorts.map((sort) => ({ field: field(database, sort.field), direction: sort.direction }))
