import {
  DATE_RANGES,
  type Filter,
  type FilterCondition,
  type PropertyDefinition,
  STATUS_GROUPS,
} from '@twigpage/schema/api'
import { type RawBuilder, sql } from 'kysely'
import { badRequest } from '../core/errors.ts'
import { type DateRange, RELATIVE_DAYS, rangeOf, resolveDay } from './dates.ts'
import {
  arrayExpr,
  checkboxExpr,
  dayExpr,
  type Env,
  emptyExpr,
  type Field,
  fieldOf,
  type Kind,
  kindOf,
  lastDayExpr,
  numberExpr,
  optionsOf,
  textExpr,
  userExpr,
} from './fields.ts'
import { isUuid } from './values.ts'

/**
 * Filter trees become parameterised SQL. Semantics, which `test/databases/reference.ts` repeats in JavaScript:
 *
 * - A condition without a value (null, empty text, empty list) is left out, as is a group that ends up empty. An empty
 *   filter matches every row.
 * - Text comparisons ignore case. `equals`, `contains`, `starts_with`, `ends_with` never match an empty value;
 *   `not_equals` and `not_contains` always match it.
 * - Numbers and dates: comparisons never match an empty value, `not_equals` always does.
 * - Select and status: `not_equals`, `none_of` and `not_in_group` match empty values.
 * - Lists (multi-select, people, relation): `any_of` needs one common element, `all_of` all given ones, `none_of` and
 *   `not_contains` match empty lists. `me` stands for the current person.
 * - Dates compare calendar days in the request's time zone. `within` includes both ends of the range. All compare the
 *   start of a date; only `ends_on_or_after` compares its last day.
 * - Relations and rollups only see linked pages the reader may see.
 *
 * Conditions on fields that do not exist (any more), or that do not fit the type, are refused in `strict` mode and left
 * out otherwise, so that a saved view survives the deletion or conversion of a property. Options, people and pages that
 * cannot exist are refused in `strict` mode as well: a name instead of an id would silently find nothing. A view whose
 * option was deleted still works, and can still be changed: see `leftovers`.
 */

type Sql = RawBuilder<unknown>
export type Mode = 'strict' | 'lenient'

const OPERATORS: Record<Kind, readonly string[]> = {
  text: ['equals', 'not_equals', 'contains', 'not_contains', 'starts_with', 'ends_with', 'is_empty', 'is_not_empty'],
  number: ['equals', 'not_equals', 'greater', 'greater_or_equal', 'less', 'less_or_equal', 'is_empty', 'is_not_empty'],
  option: ['equals', 'not_equals', 'any_of', 'none_of', 'in_group', 'not_in_group', 'is_empty', 'is_not_empty'],
  options: ['contains', 'not_contains', 'any_of', 'none_of', 'all_of', 'is_empty', 'is_not_empty'],
  people: ['contains', 'not_contains', 'any_of', 'none_of', 'all_of', 'is_empty', 'is_not_empty'],
  relation: ['contains', 'not_contains', 'any_of', 'none_of', 'all_of', 'is_empty', 'is_not_empty'],
  list: ['contains', 'not_contains', 'any_of', 'none_of', 'is_empty', 'is_not_empty'],
  user: ['equals', 'not_equals', 'any_of', 'none_of', 'is_empty', 'is_not_empty'],
  files: ['is_empty', 'is_not_empty'],
  checkbox: ['equals', 'not_equals'],
  date: [
    'equals',
    'not_equals',
    'on',
    'before',
    'after',
    'on_or_before',
    'on_or_after',
    'greater',
    'greater_or_equal',
    'less',
    'less_or_equal',
    'within',
    'ends_on_or_after',
    'is_empty',
    'is_not_empty',
  ],
}
export const operatorsFor = (kind: Kind): readonly string[] => OPERATORS[kind]

const GROUP_OPERATORS: readonly string[] = ['in_group', 'not_in_group']
/** The operators for a property, or for the title if there is none. */
export const operatorsOf = (def: PropertyDefinition | null): readonly string[] =>
  OPERATORS[def ? kindOf(def) : 'text'].filter((name) => def?.type === 'status' || !GROUP_OPERATORS.includes(name))

const MAX_DEPTH = 8
const MAX_CONDITIONS = 300

class Skip extends Error {}

/** The values in a saved filter. They were right once, so `strict` mode does not refuse them. */
export function leftovers(filter: Filter | null | undefined): ReadonlySet<string> {
  if (!filter) return new Set()
  if (filter.kind === 'condition') return new Set([filter.value].flat().filter((value) => typeof value === 'string'))
  return new Set(filter.items.flatMap((item) => [...leftovers(item)]))
}

export function compileFilter(
  filter: Filter | null | undefined,
  env: Env,
  a: string,
  mode: Mode,
  saved: ReadonlySet<string> = new Set(),
): Sql | null {
  if (!filter) return null
  let conditions = 0
  const walk = (node: Filter, depth: number): Sql | null => {
    if (depth > MAX_DEPTH) throw badRequest(`Filters can be nested at most ${MAX_DEPTH} levels deep.`)
    if (node.kind === 'condition') {
      if (++conditions > MAX_CONDITIONS) throw badRequest(`At most ${MAX_CONDITIONS} conditions.`)
      try {
        if (mode === 'strict') checkValues(node, env, saved)
        return condition(node, env, a)
      } catch (error) {
        if (error instanceof Skip) {
          if (mode === 'strict') throw badRequest(error.message, { field: node.field, operator: node.operator })
          return null
        }
        throw error
      }
    }
    const parts = node.items.map((item) => walk(item, depth + 1)).filter((part): part is Sql => part !== null)
    if (parts.length === 0) return null
    if (parts.length === 1) return parts[0]!
    return sql`(${sql.join(parts, sql.raw(node.kind === 'and' ? ' and ' : ' or '))})`
  }
  return walk(filter, 0)
}

const missing = (value: FilterCondition['value']) =>
  value === null || value === '' || (Array.isArray(value) && value.length === 0)

const NEEDS_NO_VALUE = new Set(['is_empty', 'is_not_empty'])

const named = (options: readonly { id: string; name: string }[]) =>
  options.map((option) => `${option.name} (${option.id})`).join(', ') || 'none'

/** Refuses ids that cannot be right. */
function checkValues(c: FilterCondition, env: Env, saved: ReadonlySet<string>): void {
  const field = fieldOf(env.schema, env.schema.databaseId, c.field)
  if (!field || GROUP_OPERATORS.includes(c.operator)) return
  const wrong = (right: (value: string) => boolean) =>
    [c.value].flat().find((value) => typeof value === 'string' && value !== '' && !right(value) && !saved.has(value))
  if (field.kind === 'option' || field.kind === 'options') {
    const options = optionsOf(field)
    const value = wrong((id) => options.some((option) => option.id === id))
    if (value !== undefined) throw new Skip(`${field.name}: "${value}" is no option id. Options: ${named(options)}.`)
  }
  if (field.kind === 'people' || field.kind === 'user') {
    const value = wrong((id) => id === 'me' || isUuid(id))
    if (value !== undefined) throw new Skip(`${field.name}: "${value}" is not the id of a person and not "me".`)
  }
  if (field.kind === 'relation') {
    const value = wrong(isUuid)
    if (value !== undefined) throw new Skip(`${field.name}: "${value}" is not the id of a page.`)
  }
}

function condition(c: FilterCondition, env: Env, a: string): Sql | null {
  const field = fieldOf(env.schema, env.schema.databaseId, c.field)
  if (!field) throw new Skip(`Unknown field ${c.field}. Use "title" or the id of a property.`)
  const operators = operatorsOf(field.prop?.def ?? null)
  if (!operators.includes(c.operator))
    throw new Skip(
      `${field.name}: the operator ${c.operator} does not fit ${field.prop ? `a property of type ${field.prop.def.type}` : 'the title'}. Possible: ${operators.join(', ')}.`,
    )
  if (c.operator === 'is_empty') return emptyExpr(env, a, field)
  if (c.operator === 'is_not_empty') return sql`not ${emptyExpr(env, a, field)}`
  if (!NEEDS_NO_VALUE.has(c.operator) && missing(c.value)) return null
  switch (field.kind) {
    case 'text':
      return textCondition(c, a, field)
    case 'number':
      return numberCondition(c, env, a, field)
    case 'option':
      return optionCondition(c, a, field)
    case 'options':
    case 'people':
    case 'relation':
    case 'list':
      return listCondition(c, env, a, field)
    case 'user':
      return userCondition(c, env, a, field)
    case 'checkbox': {
      if (typeof c.value !== 'boolean') throw new Skip(`${field.name}: expected true or false.`)
      const checked = checkboxExpr(a, field)
      return c.operator === 'equals' ? sql`${checked} = ${c.value}` : sql`${checked} <> ${c.value}`
    }
    case 'date':
      return dateCondition(c, env, a, field)
    case 'files':
      throw new Skip(`${field.name}: files can only be checked for being empty.`)
  }
}

const text = (c: FilterCondition, f: Field): string => {
  if (typeof c.value !== 'string')
    throw new Skip(
      `${f.name}: ${c.operator} takes one value as text.${f.kind === 'text' ? '' : ' Use any_of or none_of for several.'}`,
    )
  return c.value
}
const strings = (c: FilterCondition, f: Field): string[] => {
  if (typeof c.value === 'string') return [c.value]
  if (!Array.isArray(c.value)) throw new Skip(`${f.name}: expected a list.`)
  return c.value
}
const escapeLike = (value: string) => value.replaceAll(/[\\%_]/g, (ch) => `\\${ch}`)

function textCondition(c: FilterCondition, a: string, f: Field): Sql {
  const v = text(c, f)
  const x = sql`lower(${textExpr(a, f)})`
  const nonEmpty = sql`coalesce(${textExpr(a, f)}, '') <> ''`
  const equals = sql`(${nonEmpty} and ${x} = lower(${v}))`
  const contains = sql`(${nonEmpty} and strpos(${x}, lower(${v})) > 0)`
  switch (c.operator) {
    case 'equals':
      return equals
    case 'not_equals':
      return sql`not ${equals}`
    case 'contains':
      return contains
    case 'not_contains':
      return sql`not ${contains}`
    case 'starts_with':
      return sql`(${nonEmpty} and ${x} like lower(${`${escapeLike(v)}%`}))`
    default:
      return sql`(${nonEmpty} and ${x} like lower(${`%${escapeLike(v)}`}))`
  }
}

const COMPARE: Record<string, string> = {
  equals: '=',
  on: '=',
  greater: '>',
  after: '>',
  greater_or_equal: '>=',
  on_or_after: '>=',
  less: '<',
  before: '<',
  less_or_equal: '<=',
  on_or_before: '<=',
}

function numberCondition(c: FilterCondition, env: Env, a: string, f: Field): Sql {
  if (typeof c.value !== 'number' || !Number.isFinite(c.value)) throw new Skip(`${f.name}: expected a number.`)
  const x = numberExpr(env, a, f)
  if (c.operator === 'not_equals') return sql`(${x} is null or ${x} <> ${c.value})`
  return sql`coalesce(${x} ${sql.raw(COMPARE[c.operator]!)} ${c.value}::float8, false)`
}

function optionCondition(c: FilterCondition, a: string, f: Field): Sql {
  const x = sql`(${sql.ref(`${a}.properties`)} ->> ${f.id})`
  const has = (ids: string[]) => sql`coalesce(${x} = any(${ids}::text[]), false)`
  switch (c.operator) {
    case 'equals':
      return has([text(c, f)])
    case 'not_equals':
      return sql`not ${has([text(c, f)])}`
    case 'any_of':
      return has(strings(c, f))
    case 'none_of':
      return sql`not ${has(strings(c, f))}`
    default: {
      const groups = strings(c, f)
      if (groups.some((g) => !STATUS_GROUPS.includes(g as never)))
        throw new Skip(`${f.name}: unknown status group. Groups: ${STATUS_GROUPS.join(', ')}.`)
      const ids = optionsOf(f)
        .filter((option) => 'group' in option && groups.includes(option.group as string))
        .map((option) => option.id)
      return c.operator === 'in_group' ? has(ids) : sql`not ${has(ids)}`
    }
  }
}

const withMe = (env: Env, f: Field, values: string[]): string[] =>
  f.kind === 'people' || f.kind === 'user'
    ? values.flatMap((v) => (v === 'me' ? (env.actor.userId ? [env.actor.userId] : []) : [v]))
    : values

function listCondition(c: FilterCondition, env: Env, a: string, f: Field): Sql {
  const values = withMe(env, f, strings(c, f))
  // `me` of the system: nothing can match.
  const stored = f.kind === 'options' || f.kind === 'people'
  const arr = arrayExpr(env, a, f)
  const props = sql.ref(`${a}.properties`)
  // On stored lists, containment uses the GIN index on `properties`.
  const one = (v: string) =>
    stored
      ? sql`${props} @> ${JSON.stringify({ [f.id]: [v] })}::jsonb`
      : f.kind === 'list'
        ? sql`exists (select 1 from jsonb_array_elements(${arr}) as le(value) where le.value #>> '{}' = ${v}
            or (jsonb_typeof(le.value) = 'array' and le.value ? ${v}))`
        : sql`${arr} ? ${v}`
  const any = values.length ? sql`(${sql.join(values.map(one), sql.raw(' or '))})` : sql`false`
  const all = values.length ? sql`(${sql.join(values.map(one), sql.raw(' and '))})` : sql`false`
  switch (c.operator) {
    case 'contains':
    case 'any_of':
      return any
    case 'not_contains':
    case 'none_of':
      return sql`not ${any}`
    default:
      return all
  }
}

function userCondition(c: FilterCondition, env: Env, a: string, f: Field): Sql {
  const values = withMe(env, f, c.operator === 'equals' || c.operator === 'not_equals' ? [text(c, f)] : strings(c, f))
  const has = sql`coalesce(${userExpr(a, f)} = any(${values}::text[]), false)`
  return c.operator === 'equals' || c.operator === 'any_of' ? has : sql`not ${has}`
}

function dateCondition(c: FilterCondition, env: Env, a: string, f: Field): Sql {
  const day = dayExpr(env, a, f)
  if (c.operator === 'within') {
    if (typeof c.value !== 'string' || !DATE_RANGES.includes(c.value as DateRange))
      throw new Skip(`${f.name}: within takes one of ${DATE_RANGES.join(', ')}.`)
    const [from, to] = rangeOf(c.value as DateRange, env.today)
    return sql`coalesce(${day} between ${from}::date and ${to}::date, false)`
  }
  const resolved = typeof c.value === 'string' ? resolveDay(c.value, env.today, env.timeZone) : null
  if (!resolved)
    throw new Skip(
      `${f.name}: expected a date such as 2030-01-31 or a relative one: ${RELATIVE_DAYS.join(', ')}, or +3d, -2w, +1m, -1y.${c.value !== null && DATE_RANGES.includes(c.value as DateRange) ? ' Ranges need the operator within.' : ''}`,
    )
  if (c.operator === 'not_equals') return sql`(${day} is null or ${day} <> ${resolved}::date)`
  if (c.operator === 'ends_on_or_after') return sql`coalesce(${lastDayExpr(env, a, f)} >= ${resolved}::date, false)`
  return sql`coalesce(${day} ${sql.raw(COMPARE[c.operator]!)} ${resolved}::date, false)`
}
