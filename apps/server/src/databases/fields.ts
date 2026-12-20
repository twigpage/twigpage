import { type PropertyDefinition, type RollupFunction, type SelectOption, STATUS_GROUPS } from '@twigpage/schema/api'
import { type RawBuilder, sql } from 'kysely'
import type { Actor } from '../core/actor.ts'
import { alias, linkedIdsJson, linkedPages } from './links.ts'
import { inverseOf, type Prop, type Schema, storageOf } from './model.ts'

/**
 * SQL expressions for the values of a field (`title` or a property) of a page row with the alias `a`. Filters, sorts,
 * groups, aggregates and rollups are all built from these, so that each type has one definition of "empty", of its
 * order and of its value.
 */

export interface Env {
  actor: Actor
  schema: Schema
  timeZone: string
  /** Today in `timeZone`, as YYYY-MM-DD. */
  today: string
}

export type Kind =
  'text' | 'number' | 'option' | 'options' | 'people' | 'user' | 'files' | 'checkbox' | 'date' | 'relation' | 'list'

export interface Field {
  id: string
  name: string
  kind: Kind
  /** Null for the title. */
  prop: Prop | null
  databaseId: string
}

type Sql = RawBuilder<unknown>
export const ICU = sql.raw('"und-x-icu"')

const ROLLUP_KIND: Record<RollupFunction, Kind> = {
  show_original: 'list',
  show_unique: 'list',
  count: 'number',
  count_values: 'number',
  count_unique: 'number',
  count_empty: 'number',
  percent_empty: 'number',
  percent_not_empty: 'number',
  checked: 'number',
  unchecked: 'number',
  percent_checked: 'number',
  sum: 'number',
  average: 'number',
  median: 'number',
  min: 'number',
  max: 'number',
  range: 'number',
  earliest: 'date',
  latest: 'date',
}

export function kindOf(def: PropertyDefinition): Kind {
  switch (def.type) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      return 'text'
    case 'number':
    case 'unique_id':
      return 'number'
    case 'select':
    case 'status':
      return 'option'
    case 'multi_select':
      return 'options'
    case 'person':
      return 'people'
    case 'created_by':
    case 'edited_by':
      return 'user'
    case 'files':
      return 'files'
    case 'checkbox':
      return 'checkbox'
    case 'date':
    case 'created_time':
    case 'edited_time':
      return 'date'
    case 'relation':
      return 'relation'
    case 'rollup':
      return ROLLUP_KIND[def.config.function]
  }
}

/** The field of a database, or null if it does not exist or is deleted. */
export function fieldOf(schema: Schema, databaseId: string, id: string): Field | null {
  if (id === 'title') return { id, name: 'Title', kind: 'text', prop: null, databaseId }
  const prop = schema.related.get(databaseId)?.get(id)
  if (!prop || prop.deletedAt) return null
  return { id, name: prop.name, kind: kindOf(prop.def), prop, databaseId }
}

const col = (a: string, column: string) => sql.ref(`${a}.${column}`)
const stored = (a: string, f: Field) => sql`${col(a, 'properties')} -> ${f.id}`
const storedText = (a: string, f: Field) => sql`${col(a, 'properties')} ->> ${f.id}`

export const optionsOf = (f: Field): readonly SelectOption[] => {
  const def = f.prop?.def
  return def && (def.type === 'select' || def.type === 'multi_select' || def.type === 'status')
    ? def.config.options
    : []
}

/** Text value; empty text counts as empty. */
export function textExpr(a: string, f: Field): Sql {
  return f.prop ? storedText(a, f) : col(a, 'title')
}

export function numberExpr(env: Env, a: string, f: Field): Sql {
  if (f.prop?.def.type === 'unique_id') return sql`${col(a, 'row_number')}::float8`
  if (f.prop?.def.type === 'rollup') return rollup(env, a, f).number
  return sql`(case when jsonb_typeof(${stored(a, f)}) = 'number' then (${storedText(a, f)})::float8 end)`
}

/** JSON array: options, people, files, linked pages or rolled-up values. Never null. */
export function arrayExpr(env: Env, a: string, f: Field): Sql {
  if (f.kind === 'relation') return relationJson(env, a, f)
  if (f.kind === 'list') return rollup(env, a, f).list
  return sql`(case when jsonb_typeof(${stored(a, f)}) = 'array' then ${stored(a, f)} else '[]'::jsonb end)`
}

export function userExpr(a: string, f: Field): Sql {
  return sql`${col(a, f.prop?.def.type === 'created_by' ? 'created_by' : 'updated_by')}::text`
}

export function checkboxExpr(a: string, f: Field): Sql {
  return sql`coalesce(${stored(a, f)} = 'true'::jsonb, false)`
}

/** The start of a date as text, as stored: `2030-01-31` or a date-time with offset. */
function dateStart(env: Env, a: string, f: Field): Sql {
  const type = f.prop?.def.type
  if (type === 'created_time')
    return sql`to_char(${col(a, 'created_at')} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
  if (type === 'edited_time')
    return sql`to_char(${col(a, 'updated_at')} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
  if (type === 'rollup') return rollup(env, a, f).dateStart
  return sql`(${stored(a, f)} ->> 'start')`
}

/** Calendar day in the time zone of the request. */
export function dayOf(env: Env, start: Sql): Sql {
  return sql`(case when length(${start}) = 10 then (${start})::date else ((${start})::timestamptz at time zone ${env.timeZone})::date end)`
}
/** Instant, for sorting; a date alone counts as midnight in the time zone of the request. */
export function instantOf(env: Env, start: Sql): Sql {
  return sql`(case when length(${start}) = 10 then ((${start})::date::timestamp at time zone ${env.timeZone}) else (${start})::timestamptz end)`
}

export function dayExpr(env: Env, a: string, f: Field): Sql {
  const type = f.prop?.def.type
  if (type === 'created_time') return sql`(${col(a, 'created_at')} at time zone ${env.timeZone})::date`
  if (type === 'edited_time') return sql`(${col(a, 'updated_at')} at time zone ${env.timeZone})::date`
  return dayOf(env, dateStart(env, a, f))
}

/** Last calendar day of a date with an end, otherwise the same day as `dayExpr`. */
export function lastDayExpr(env: Env, a: string, f: Field): Sql {
  if (f.prop?.def.type !== 'date') return dayExpr(env, a, f)
  return dayOf(env, sql`coalesce(${stored(a, f)} ->> 'end', ${stored(a, f)} ->> 'start')`)
}

export function instantExpr(env: Env, a: string, f: Field): Sql {
  const type = f.prop?.def.type
  if (type === 'created_time') return col(a, 'created_at')
  if (type === 'edited_time') return col(a, 'updated_at')
  return instantOf(env, dateStart(env, a, f))
}

/** Whether the value is empty, in the sense of `is_empty`. */
export function emptyExpr(env: Env, a: string, f: Field): Sql {
  switch (f.kind) {
    case 'text':
      return sql`coalesce(${textExpr(a, f)}, '') = ''`
    case 'number':
      return sql`${numberExpr(env, a, f)} is null`
    case 'option':
      return sql`coalesce(${storedText(a, f)}, '') = ''`
    case 'user':
      return sql`${userExpr(a, f)} is null`
    case 'checkbox':
      return sql`not ${checkboxExpr(a, f)}`
    case 'date':
      return sql`${dateStart(env, a, f)} is null`
    default:
      return sql`jsonb_array_length(${arrayExpr(env, a, f)}) = 0`
  }
}

/** The value as JSON, as the API returns it. */
export function jsonExpr(env: Env, a: string, f: Field): Sql {
  if (!f.prop) return sql`to_jsonb(${col(a, 'title')})`
  switch (f.prop.def.type) {
    case 'relation':
      return relationJson(env, a, f)
    case 'rollup':
      return rollup(env, a, f).json
    case 'unique_id':
      return sql`to_jsonb(${col(a, 'row_number')})`
    case 'created_time':
    case 'edited_time':
      return sql`to_jsonb(${dateStart(env, a, f)})`
    case 'created_by':
    case 'edited_by':
      return sql`to_jsonb(${userExpr(a, f)})`
    default:
      return stored(a, f)
  }
}

function relationJson(env: Env, a: string, f: Field): Sql {
  const prop = f.prop!
  if (prop.def.type !== 'relation') throw new Error('not a relation')
  const storage = storageOf(prop, inverseOf(env.schema, prop))
  return linkedIdsJson(storage, col(a, 'id'), env.actor, prop.def.config.databaseId)
}

export interface RollupSql {
  json: Sql
  number: Sql
  dateStart: Sql
  list: Sql
}

const NULL_NUMBER = sql`null::float8`
const NULL_TEXT = sql`null::text`
const EMPTY_LIST = sql`'[]'::jsonb`

/**
 * A rollup for the row `a`: one correlated subquery over the visible linked pages, so that a page of rows is computed
 * in one statement. A rollup whose relation or rolled-up property is gone or does not fit the function is empty.
 */
export function rollup(env: Env, a: string, f: Field): RollupSql {
  const def = f.prop?.def
  if (def?.type !== 'rollup') throw new Error('not a rollup')
  const { relationId, propertyId, function: fn } = def.config
  const relation = env.schema.all.get(relationId)
  const kind = ROLLUP_KIND[fn]
  const empty: RollupSql = {
    json:
      kind === 'list'
        ? sql`jsonb_build_object('kind', 'list', 'values', '[]'::jsonb)`
        : sql`jsonb_build_object('kind', ${kind}::text, 'value', null)`,
    number: NULL_NUMBER,
    dateStart: NULL_TEXT,
    list: EMPTY_LIST,
  }
  if (!relation || relation.deletedAt || relation.def.type !== 'relation') return empty
  const targetDb = relation.def.config.databaseId
  const target = fieldOf(env.schema, targetDb, propertyId)
  if (!target || target.prop?.def.type === 'rollup') return empty
  const storage = storageOf(relation, inverseOf(env.schema, relation))
  const links = linkedPages(storage, col(a, 'id'), env.actor, targetDb)
  const t = links.page
  const over = (select: Sql) => sql`(select ${select} from ${links.from})`
  const isArray = ['options', 'people', 'files', 'relation'].includes(target.kind)
  const raw = isArray ? arrayExpr(env, t, target) : jsonExpr(env, t, target)
  const isEmpty = emptyExpr(env, t, target)
  const count = sql`count(*)`
  const emptyCount = sql`count(*) filter (where ${isEmpty})`
  const percent = (part: Sql) => sql`(100.0 * ${part} / nullif(count(*), 0))::float8`
  const numberOf = (select: Sql) => over(sql`(${select})::float8`)
  const e = (inner: (value: Sql) => Sql) => {
    const name = alias('e')
    return sql`(select ${inner(sql.raw(`${name}.value`))} from ${links.from} cross join lateral jsonb_array_elements(${raw}) as ${sql.raw(`${name}(value)`)})`
  }

  let number: Sql = NULL_NUMBER
  let list: Sql = EMPTY_LIST
  let dateStartSql: Sql = NULL_TEXT
  const n = target.kind === 'number' ? numberExpr(env, t, target) : null
  const checked = target.kind === 'checkbox' ? checkboxExpr(t, target) : null
  switch (fn) {
    case 'count':
      number = numberOf(count)
      break
    case 'count_values':
      number = isArray
        ? numberOf(sql`coalesce(sum(jsonb_array_length(${raw})), 0)`)
        : numberOf(sql`count(*) filter (where not ${isEmpty})`)
      break
    case 'count_unique':
      number = isArray
        ? e((v) => sql`count(distinct ${v})::float8`)
        : numberOf(sql`count(distinct ${raw}) filter (where not ${isEmpty})`)
      break
    case 'count_empty':
      number = numberOf(emptyCount)
      break
    case 'percent_empty':
      number = over(percent(emptyCount))
      break
    case 'percent_not_empty':
      number = over(percent(sql`count(*) filter (where not ${isEmpty})`))
      break
    case 'checked':
    case 'unchecked':
    case 'percent_checked':
      if (checked) {
        const part =
          fn === 'unchecked' ? sql`count(*) filter (where not ${checked})` : sql`count(*) filter (where ${checked})`
        number = fn === 'percent_checked' ? over(percent(part)) : numberOf(part)
      }
      break
    case 'sum':
      if (n) number = numberOf(sql`coalesce(sum(${n}), 0)`)
      break
    case 'average':
      if (n) number = numberOf(sql`avg(${n})`)
      break
    case 'median':
      if (n) number = numberOf(sql`percentile_cont(0.5) within group (order by ${n})`)
      break
    case 'min':
      if (n) number = numberOf(sql`min(${n})`)
      break
    case 'max':
      if (n) number = numberOf(sql`max(${n})`)
      break
    case 'range':
      if (n) number = numberOf(sql`max(${n}) - min(${n})`)
      else if (target.kind === 'date') {
        const instant = instantExpr(env, t, target)
        number = numberOf(sql`extract(epoch from max(${instant}) - min(${instant})) / 86400`)
      }
      break
    case 'earliest':
    case 'latest':
      if (target.kind === 'date') {
        const instant = instantExpr(env, t, target)
        dateStartSql = sql`(select ${dateStart(env, t, target)} from ${links.from}
          where ${dateStart(env, t, target)} is not null order by ${instant} ${sql.raw(fn === 'earliest' ? 'asc' : 'desc')} limit 1)`
      }
      break
    case 'show_original':
      list = isArray
        ? e((v) => sql`coalesce(jsonb_agg(${v}), '[]'::jsonb)`)
        : over(
            sql`coalesce(jsonb_agg(${raw} order by ${sql.ref(links.at)}, ${sql.ref(`${t}.id`)}) filter (where not ${isEmpty}), '[]'::jsonb)`,
          )
      break
    case 'show_unique':
      list = isArray
        ? e((v) => sql`coalesce(jsonb_agg(distinct ${v}), '[]'::jsonb)`)
        : over(sql`coalesce(jsonb_agg(distinct ${raw}) filter (where not ${isEmpty}), '[]'::jsonb)`)
      break
  }
  const json =
    kind === 'list'
      ? sql`jsonb_build_object('kind', 'list', 'values', ${list})`
      : kind === 'date'
        ? sql`jsonb_build_object('kind', 'date', 'value', case when ${dateStartSql} is null then null else jsonb_build_object('start', ${dateStartSql}, 'end', null) end)`
        : sql`jsonb_build_object('kind', 'number', 'value', ${number})`
  return { json, number, dateStart: dateStartSql, list }
}

/** Order of status groups for grouping. */
export const STATUS_GROUP_ORDER = STATUS_GROUPS
