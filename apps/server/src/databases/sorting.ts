import { type Aggregate, STATUS_GROUPS, type ViewConfig } from '@twigpage/schema/api'
import { type RawBuilder, sql } from 'kysely'
import {
  arrayExpr,
  checkboxExpr,
  dayExpr,
  type Env,
  emptyExpr,
  type Field,
  ICU,
  instantExpr,
  numberExpr,
  optionsOf,
  textExpr,
  userExpr,
} from './fields.ts'

type Sql = RawBuilder<unknown>

export type KeyType = 'text' | 'float8' | 'int' | 'timestamptz' | 'boolean'
export interface SortKey {
  expr: Sql
  type: KeyType
}

const optionIds = (f: Field) => optionsOf(f).map((option) => option.id)
const userName = (id: Sql) => sql`((select name from users where id::text = ${id}) collate ${ICU})`

/**
 * Sort value of a field, or null if the type cannot be sorted. Text sorts with the ICU root collation: case and
 * accents only decide between otherwise equal texts, umlauts sort next to their base letter. Options sort in the order
 * of the property's options, people by name. Empty values sort last in both directions (see `query.ts`).
 */
export function sortKey(env: Env, a: string, f: Field): SortKey | null {
  switch (f.kind) {
    case 'text':
      return { expr: sql`(nullif(${textExpr(a, f)}, '') collate ${ICU})`, type: 'text' }
    case 'number':
      return { expr: numberExpr(env, a, f), type: 'float8' }
    case 'option':
      return {
        expr: sql`array_position(${optionIds(f)}::text[], ${sql.ref(`${a}.properties`)} ->> ${f.id})`,
        type: 'int',
      }
    case 'options':
      return { expr: sql`array_position(${optionIds(f)}::text[], ${arrayExpr(env, a, f)} ->> 0)`, type: 'int' }
    case 'people':
      return { expr: userName(sql`${arrayExpr(env, a, f)} ->> 0`), type: 'text' }
    case 'user':
      return { expr: userName(userExpr(a, f)), type: 'text' }
    case 'checkbox':
      return { expr: checkboxExpr(a, f), type: 'boolean' }
    case 'date':
      return { expr: instantExpr(env, a, f), type: 'timestamptz' }
    default:
      return null
  }
}

/** Rows `(key, ord)` of the groups a row belongs to; a row with an empty value is in the group with key null. */
export function groupKeys(env: Env, a: string, f: Field, mode: ViewConfig['groupMode']): Sql | null {
  const one = (key: Sql, ord: Sql) => sql`(select ${key} as key, ${ord} as ord)`
  switch (f.kind) {
    case 'text': {
      const value = sql`nullif(${textExpr(a, f)}, '')`
      return one(value, sql`${value} collate ${ICU}`)
    }
    case 'number': {
      const value = numberExpr(env, a, f)
      return one(sql`${value}::text`, value)
    }
    case 'option': {
      const value = sql`(${sql.ref(`${a}.properties`)} ->> ${f.id})`
      if (mode === 'group' && f.prop?.def.type === 'status') {
        const groups: Record<string, string> = {}
        for (const option of optionsOf(f)) if ('group' in option) groups[option.id] = option.group as string
        const group = sql`(${JSON.stringify(groups)}::jsonb ->> ${value})`
        return one(group, sql`array_position(${[...STATUS_GROUPS]}::text[], ${group})`)
      }
      return one(value, sql`array_position(${optionIds(f)}::text[], ${value})`)
    }
    case 'options':
    case 'people':
    case 'relation': {
      const arr = arrayExpr(env, a, f)
      const ord =
        f.kind === 'options'
          ? sql`array_position(${optionIds(f)}::text[], ge.value)`
          : f.kind === 'people'
            ? userName(sql`ge.value`)
            : sql`ge.value`
      return sql`(select ge.value as key, ${ord} as ord from jsonb_array_elements_text(${arr}) as ge(value)
        union all select null, null where jsonb_array_length(${arr}) = 0)`
    }
    case 'user': {
      const value = userExpr(a, f)
      return one(value, userName(value))
    }
    case 'checkbox': {
      const value = checkboxExpr(a, f)
      return one(sql`${value}::text`, sql`${value}::int`)
    }
    case 'date': {
      const day = dayExpr(env, a, f)
      const unit = mode === 'week' || mode === 'month' || mode === 'year' ? mode : null
      const bucket = unit ? sql`date_trunc(${unit}, (${day})::timestamp)::date` : day
      return one(sql`${bucket}::text`, bucket)
    }
    default:
      return null
  }
}

/**
 * Aggregate of a column over the rows of the query, or null where it does not fit the type. Percentages are 0 to 100.
 * Earliest and latest dates come as ISO text for the whole table and as milliseconds since 1970 for groups, because
 * group aggregates are numbers.
 */
export function aggregateExpr(env: Env, a: string, f: Field, aggregate: Aggregate, grouped: boolean): Sql | null {
  const isEmpty = emptyExpr(env, a, f)
  const isList = ['options', 'people', 'relation', 'files', 'list'].includes(f.kind)
  const percent = (part: Sql) => sql`(100.0 * ${part} / nullif(count(*), 0))::float8`
  const notEmpty = sql`count(*) filter (where not ${isEmpty})`
  switch (aggregate) {
    case 'count':
      return sql`count(*)::float8`
    case 'count_values':
      return isList
        ? sql`coalesce(sum(jsonb_array_length(${arrayExpr(env, a, f)})), 0)::float8`
        : sql`${notEmpty}::float8`
    case 'count_unique': {
      if (isList)
        return sql`(select count(distinct cu.value)::float8 from jsonb_array_elements(jsonb_agg(${arrayExpr(env, a, f)})) as ca(value)
          cross join lateral jsonb_array_elements(ca.value) as cu(value))`
      const value = uniqueValue(env, a, f)
      return sql`(count(distinct ${value}) filter (where not ${isEmpty}))::float8`
    }
    case 'count_empty':
      return sql`(count(*) filter (where ${isEmpty}))::float8`
    case 'percent_empty':
      return percent(sql`count(*) filter (where ${isEmpty})`)
    case 'percent_not_empty':
      return percent(notEmpty)
    case 'checked':
    case 'unchecked':
    case 'percent_checked': {
      if (f.kind !== 'checkbox') return null
      const checked = checkboxExpr(a, f)
      const part =
        aggregate === 'unchecked'
          ? sql`count(*) filter (where not ${checked})`
          : sql`count(*) filter (where ${checked})`
      return aggregate === 'percent_checked' ? percent(part) : sql`${part}::float8`
    }
    case 'min':
    case 'max': {
      if (f.kind === 'date') {
        const instant = instantExpr(env, a, f)
        const fn = sql.raw(aggregate)
        return grouped
          ? sql`(extract(epoch from ${fn}(${instant})) * 1000)::float8`
          : sql`to_char(${fn}(${instant}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
      }
      if (f.kind !== 'number') return null
      return sql`${sql.raw(aggregate)}(${numberExpr(env, a, f)})::float8`
    }
    case 'sum':
    case 'average':
    case 'median': {
      if (f.kind !== 'number') return null
      const n = numberExpr(env, a, f)
      if (aggregate === 'sum') return sql`coalesce(sum(${n}), 0)::float8`
      if (aggregate === 'average') return sql`avg(${n})::float8`
      return sql`(percentile_cont(0.5) within group (order by ${n}))::float8`
    }
  }
}

function uniqueValue(env: Env, a: string, f: Field): Sql {
  switch (f.kind) {
    case 'text':
      return sql`lower(${textExpr(a, f)})`
    case 'number':
      return numberExpr(env, a, f)
    case 'option':
      return sql`(${sql.ref(`${a}.properties`)} ->> ${f.id})`
    case 'user':
      return userExpr(a, f)
    case 'checkbox':
      return checkboxExpr(a, f)
    default:
      return dayExpr(env, a, f)
  }
}
