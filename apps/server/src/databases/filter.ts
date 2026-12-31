import type { Filter, FilterCondition } from '@twigpage/schema/api'
import {
  type DateRange,
  idProblem,
  missingValue,
  operatorsOf,
  rangeOf,
  resolveDay,
  valueProblem,
} from '@twigpage/schema/values'
import { type RawBuilder, sql } from 'kysely'
import { badRequest } from '../core/errors.ts'
import {
  arrayExpr,
  checkboxExpr,
  dayExpr,
  type Env,
  emptyExpr,
  type Field,
  fieldOf,
  lastDayExpr,
  numberExpr,
  optionsOf,
  textExpr,
  userExpr,
} from './fields.ts'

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
 * option was deleted still works, and can still be changed: see `leftovers` in `@twigpage/schema/values`.
 */

type Sql = RawBuilder<unknown>
export type Mode = 'strict' | 'lenient'

const MAX_DEPTH = 8
const MAX_CONDITIONS = 300

class Skip extends Error {}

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

/** Refuses ids that cannot be right. */
function checkValues(c: FilterCondition, env: Env, saved: ReadonlySet<string>): void {
  const field = fieldOf(env.schema, env.schema.databaseId, c.field)
  if (!field) return
  for (const value of [c.value].flat()) {
    if (typeof value !== 'string' || saved.has(value)) continue
    const problem = idProblem(field.prop?.def ?? null, c, value)
    if (problem) throw new Skip(`${field.name}: ${problem}`)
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
  if (missingValue(c)) return null
  const problem = valueProblem(field.prop?.def ?? null, c)
  if (problem) throw new Skip(`${field.name}: ${problem}`)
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
      const checked = checkboxExpr(a, field)
      return c.operator === 'equals' ? sql`${checked} = ${c.value}` : sql`${checked} <> ${c.value}`
    }
    case 'date':
      return dateCondition(c, env, a, field)
    case 'files':
      return null
  }
}

// The values were checked with `valueProblem` before these are called.
const text = (c: FilterCondition): string => c.value as string
const strings = (c: FilterCondition): string[] => [c.value as string | string[]].flat()
const escapeLike = (value: string) => value.replaceAll(/[\\%_]/g, (ch) => `\\${ch}`)

function textCondition(c: FilterCondition, a: string, f: Field): Sql {
  const v = text(c)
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
  const value = c.value as number
  const x = numberExpr(env, a, f)
  if (c.operator === 'not_equals') return sql`(${x} is null or ${x} <> ${value})`
  return sql`coalesce(${x} ${sql.raw(COMPARE[c.operator]!)} ${value}::float8, false)`
}

function optionCondition(c: FilterCondition, a: string, f: Field): Sql {
  const x = sql`(${sql.ref(`${a}.properties`)} ->> ${f.id})`
  const has = (ids: string[]) => sql`coalesce(${x} = any(${ids}::text[]), false)`
  switch (c.operator) {
    case 'equals':
      return has([text(c)])
    case 'not_equals':
      return sql`not ${has([text(c)])}`
    case 'any_of':
      return has(strings(c))
    case 'none_of':
      return sql`not ${has(strings(c))}`
    default: {
      const groups = strings(c)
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
  const values = withMe(env, f, strings(c))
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
  const values = withMe(env, f, c.operator === 'equals' || c.operator === 'not_equals' ? [text(c)] : strings(c))
  const has = sql`coalesce(${userExpr(a, f)} = any(${values}::text[]), false)`
  return c.operator === 'equals' || c.operator === 'any_of' ? has : sql`not ${has}`
}

function dateCondition(c: FilterCondition, env: Env, a: string, f: Field): Sql {
  const day = dayExpr(env, a, f)
  if (c.operator === 'within') {
    const [from, to] = rangeOf(c.value as DateRange, env.today)
    return sql`coalesce(${day} between ${from}::date and ${to}::date, false)`
  }
  const resolved = resolveDay(c.value as string, env.today, env.timeZone)
  if (c.operator === 'not_equals') return sql`(${day} is null or ${day} <> ${resolved}::date)`
  if (c.operator === 'ends_on_or_after') return sql`coalesce(${lastDayExpr(env, a, f)} >= ${resolved}::date, false)`
  return sql`coalesce(${day} ${sql.raw(COMPARE[c.operator]!)} ${resolved}::date, false)`
}
