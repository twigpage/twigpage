import {
  type DatabaseSummary,
  type Filter,
  type GroupSummary,
  QueryDatabase,
  type QueryResult,
  type Row,
  type Sort,
  STATUS_GROUPS,
  ViewConfig,
} from '@twigpage/schema/api'
import { leftovers, todayIn } from '@twigpage/schema/values'
import { type RawBuilder, sql } from 'kysely'
import type { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import { badRequest, notFound } from '../core/errors.ts'
import { sha256 } from '../core/ids.ts'
import type { Db } from '../db/index.ts'
import { requirePage, visible } from '../permissions/index.ts'
import { type Env, type Field, fieldOf, jsonExpr, optionsOf } from './fields.ts'
import { compileFilter, type Mode } from './filter.ts'
import { linkedPages } from './links.ts'
import { inverseOf, loadSchema, parentRelation, type Schema, type Storage, storageOf } from './model.ts'
import { aggregateExpr, groupKeys, type SortKey, sortKey } from './sorting.ts'

type Sql = RawBuilder<unknown>
export type QueryInput = z.infer<typeof QueryDatabase>

export interface ViewRecord {
  id: string
  databaseId: string
  name: string
  type: string
  config: ViewConfig
}

export const parseViewConfig = (raw: unknown): ViewConfig => {
  const parsed = ViewConfig.safeParse(raw)
  // A config that no longer parses (older format) falls back to the defaults instead of breaking the database.
  return parsed.success ? parsed.data : ViewConfig.parse({})
}

export async function loadView(db: Db, databaseId: string, viewId: string): Promise<ViewRecord> {
  const row = await db
    .selectFrom('views')
    .selectAll()
    .where('id', '=', viewId)
    .where('database_id', '=', databaseId)
    .executeTakeFirst()
  if (!row) throw notFound('View')
  return { id: row.id, databaseId, name: row.name, type: row.type, config: parseViewConfig(row.config) }
}

const knownZones = new Set<string>(['UTC'])
async function checkTimeZone(db: Db, timeZone: string): Promise<string> {
  try {
    todayIn(timeZone)
  } catch {
    throw badRequest(`Unknown time zone ${timeZone}.`)
  }
  if (!knownZones.has(timeZone)) {
    const { rows } = await sql<{
      ok: boolean
    }>`select exists (select 1 from pg_timezone_names where name = ${timeZone}) as ok`.execute(db)
    if (!rows[0]?.ok) throw badRequest(`Unknown time zone ${timeZone}.`)
    knownZones.add(timeZone)
  }
  return timeZone
}

interface ResolvedSort {
  field: Field
  key: SortKey
  desc: boolean
}

export interface Prepared {
  env: Env
  view: ViewRecord | null
  /** All conditions for a row with alias `a`, without the base conditions and the cursor. */
  conditions: (a: string, withParent?: boolean) => Sql[]
  sorts: ResolvedSort[]
  /** Set when rows are shown as a tree of sub-items. */
  nested: {
    parents: (a: string) => ReturnType<typeof linkedPages>
    children: (a: string) => ReturnType<typeof linkedPages>
  } | null
  signature: string
  limit: number
  cursor: string | null
  offset: number
}

/** Rows of the database the actor may see, without templates and pages in the trash. */
export function baseConditions(env: Env, a: string): Sql[] {
  return [
    sql`${sql.ref(`${a}.database_id`)} = ${env.schema.databaseId}::uuid`,
    sql`${sql.ref(`${a}.deleted_at`)} is null`,
    sql`not ${sql.ref(`${a}.is_template`)}`,
    visible(env.actor, 'view', `${a}.access_root`),
  ]
}

export const and = (parts: readonly Sql[]): Sql => (parts.length ? sql.join(parts, sql.raw(' and ')) : sql`true`)

function searchCondition(env: Env, a: string, search: string | undefined): Sql | null {
  const terms = (search ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 10)
  if (terms.length === 0) return null
  const texts = env.schema.props
    .filter((p) => ['text', 'url', 'email', 'phone'].includes(p.def.type))
    .map((p) => sql`${sql.ref(`${a}.properties`)} ->> ${p.id}`)
  const haystack = sql`lower(concat_ws(' ', ${sql.join([sql.ref(`${a}.title`), ...texts])}))`
  return and(terms.map((term) => sql`strpos(${haystack}, lower(${term})) > 0`))
}

function resolveSorts(env: Env, sorts: readonly Sort[], mode: Mode): ResolvedSort[] {
  const out: ResolvedSort[] = []
  for (const sort of sorts) {
    const field = fieldOf(env.schema, env.schema.databaseId, sort.field)
    const key = field ? sortKey(env, 'p', field) : null
    if (!field || !key) {
      if (mode === 'strict') throw badRequest(`Cannot sort by ${sort.field}.`, { field: sort.field })
      continue
    }
    if (out.some((s) => s.field.id === field.id)) continue
    out.push({ field, key, desc: sort.direction === 'desc' })
  }
  return out
}

export async function prepare(
  db: Db,
  actor: Actor,
  databaseId: string,
  raw: unknown,
  options: { flat?: boolean } = {},
): Promise<Prepared> {
  const parsed = QueryDatabase.safeParse(raw)
  if (!parsed.success) throw badRequest('The query is not valid.', parsed.error.issues)
  const input = parsed.data
  if (input.cursor && input.offset) throw badRequest('Give either a cursor or an offset, not both.')
  const access = await requirePage(db, actor, databaseId, 'view')
  if (access.page.kind !== 'database') throw notFound('Database')
  const timeZone = await checkTimeZone(db, input.timeZone)
  const schema = await loadSchema(db, databaseId)
  const env: Env = { actor, schema, timeZone, today: todayIn(timeZone) }
  const view = input.viewId ? await loadView(db, databaseId, input.viewId) : null
  const config = view?.config ?? parseViewConfig({})

  const filters: { filter: Filter | null | undefined; mode: Mode }[] = [
    input.filter !== undefined ? { filter: input.filter, mode: 'strict' } : { filter: config.filter, mode: 'lenient' },
    { filter: input.extraFilter, mode: 'strict' },
  ]
  const sorts = input.sorts ? resolveSorts(env, input.sorts, 'strict') : resolveSorts(env, config.sorts, 'lenient')

  let groupCondition: ((a: string) => Sql) | null = null
  if (input.group) {
    const field = fieldOf(schema, databaseId, input.group.field)
    const mode = input.group.mode ?? config.groupMode
    const keys = field ? groupKeys(env, 'x', field, mode) : null
    if (!field || !keys) throw badRequest(`Cannot group by ${input.group.field}.`)
    const key = input.group.key
    groupCondition = (a) =>
      sql`exists (select 1 from ${groupKeys(env, a, field, mode)!} as g where g.key is not distinct from ${key}::text)`
  }

  const nestedWanted = input.parentRowId !== undefined || (config.nested && !options.flat)
  const parent = parentRelation(schema)
  if (input.parentRowId !== undefined && !parent) throw badRequest('This database has no relation for sub-items.')
  let nested: Prepared['nested'] = null
  if (nestedWanted && parent) {
    const storage = storageOf(parent.prop, inverseOf(schema, parent.prop))
    const reverse: Storage = { ...storage, forward: !storage.forward }
    const link = (s: Storage) => (a: string) => linkedPages(s, sql.ref(`${a}.id`), actor, databaseId)
    nested = parent.childToParent
      ? { parents: link(storage), children: link(reverse) }
      : { parents: link(reverse), children: link(storage) }
  }
  const parentRowId = input.parentRowId === undefined ? (nested ? null : undefined) : input.parentRowId

  const saved = leftovers(config.filter)
  // Compiled once to report errors early; the closures compile again for other aliases.
  for (const { filter, mode } of filters) compileFilter(filter, env, 'p', mode, saved)
  const conditions = (a: string, withParent = true): Sql[] => {
    const parts: Sql[] = []
    for (const { filter, mode } of filters) {
      const compiled = compileFilter(filter, env, a, mode, saved)
      if (compiled) parts.push(compiled)
    }
    const search = searchCondition(env, a, input.search)
    if (search) parts.push(search)
    if (groupCondition) parts.push(groupCondition(a))
    if (nested && parentRowId !== undefined && withParent) {
      const parents = nested.parents(a)
      parts.push(
        parentRowId === null
          ? sql`not exists (select 1 from ${parents.from})`
          : sql`exists (select 1 from ${parents.from} where ${sql.ref(`${parents.page}.id`)} = ${parentRowId}::uuid)`,
      )
    }
    return parts
  }

  const signature = sha256(
    JSON.stringify([
      databaseId,
      input.viewId ?? null,
      input.filter ?? null,
      input.extraFilter ?? null,
      sorts.map((s) => [s.field.id, s.desc]),
      input.search ?? null,
      input.group ?? null,
      parentRowId ?? null,
      timeZone,
    ]),
  ).slice(0, 16)
  const { limit, cursor = null, offset = 0 } = input
  return { env, view, conditions, sorts, nested, signature, limit, cursor, offset }
}

// Cursors ------------------------------------------------------------------------------------------------------------

interface CursorData {
  s: string
  k: (string | null)[]
  id: string
}

function encodeCursor(data: CursorData): string {
  return Buffer.from(JSON.stringify(data)).toString('base64url')
}

function decodeCursor(prepared: Prepared): CursorData | null {
  if (!prepared.cursor) return null
  let data: unknown
  try {
    data = JSON.parse(Buffer.from(prepared.cursor, 'base64url').toString('utf8'))
  } catch {
    throw badRequest('The cursor is not valid.')
  }
  const cursor = data as CursorData
  const ok =
    typeof cursor === 'object' &&
    cursor !== null &&
    cursor.s === prepared.signature &&
    typeof cursor.id === 'string' &&
    /^[0-9a-f-]{36}$/.test(cursor.id) &&
    Array.isArray(cursor.k) &&
    cursor.k.length === prepared.sorts.length &&
    cursor.k.every((k) => k === null || typeof k === 'string')
  if (!ok) throw badRequest('The cursor does not belong to this query.')
  return cursor
}

/**
 * Keyset paging: rows strictly after the cursor in the order (empty last, value, id). Comparing on the stored keys
 * instead of an offset keeps paging stable while rows are added or changed.
 */
function afterCursor(sorts: ResolvedSort[], cursor: CursorData): Sql {
  const alternatives: Sql[] = []
  const equal: Sql[] = []
  sorts.forEach((sort, index) => {
    const value = cursor.k[index]
    const expr = sort.key.expr
    const typed = sql`${value}::text::${sql.raw(sort.key.type)}`
    if (value === null) {
      equal.push(sql`${expr} is null`)
      return
    }
    const op = sql.raw(sort.desc ? '<' : '>')
    alternatives.push(and([...equal, sql`(${expr} is null or ${expr} ${op} ${typed})`]))
    equal.push(sql`${expr} = ${typed}`)
  })
  alternatives.push(and([...equal, sql`p.id > ${cursor.id}::uuid`]))
  return sql`(${sql.join(
    alternatives.map((alt) => sql`(${alt})`),
    sql.raw(' or '),
  )})`
}

const orderBy = (sorts: ResolvedSort[]): Sql =>
  sql.join([
    ...sorts.flatMap((sort) => [
      sql`(${sort.key.expr}) is null`,
      sql`${sort.key.expr} ${sql.raw(sort.desc ? 'desc' : 'asc')}`,
    ]),
    sql`p.id`,
  ])

// Rows ---------------------------------------------------------------------------------------------------------------

interface RawRow {
  id: string
  title: string
  icon: string | null
  cover: string | null
  properties: Record<string, unknown>
  row_number: number | null
  created_at: Date
  updated_at: Date
  created_by: string | null
  updated_by: string | null
  child_count: number | null
  [key: string]: unknown
}

/** Ids and sort keys of one page of rows. Exported for EXPLAIN in the benchmark. */
export function hitsQuery(prepared: Prepared) {
  const cursor = decodeCursor(prepared)
  const where = and([
    ...baseConditions(prepared.env, 'p'),
    ...prepared.conditions('p'),
    ...(cursor ? [afterCursor(prepared.sorts, cursor)] : []),
  ])
  const keys = prepared.sorts.map((sort, i) => sql`(${sort.key.expr})::text as ${sql.ref(`k${i}`)}`)
  return sql<{ id: string; [key: string]: unknown }>`
    select p.id, ${sql.join([...keys, sql`1 as one`])} from pages p where ${where}
    order by ${orderBy(prepared.sorts)} limit ${prepared.limit + 1} offset ${prepared.offset}`
}

export async function queryRows(db: Db, prepared: Prepared): Promise<QueryResult> {
  const { rows: hits } = await hitsQuery(prepared).execute(db)
  const more = hits.length > prepared.limit
  const page = hits.slice(0, prepared.limit)
  const { rows, refs } = await loadRows(
    db,
    prepared,
    page.map((hit) => hit.id),
  )
  const last = page[page.length - 1]
  const nextCursor =
    more && last
      ? encodeCursor({
          s: prepared.signature,
          k: prepared.sorts.map((_, i) => (last[`k${i}`] as string | null) ?? null),
          id: last.id,
        })
      : null
  const total = await countRows(db, prepared)
  return { rows, nextCursor, total, ...refs }
}

export async function countRows(db: Db, prepared: Prepared): Promise<number> {
  const where = and([...baseConditions(prepared.env, 'p'), ...prepared.conditions('p')])
  const { rows } = await sql<{ n: number }>`select count(*)::int as n from pages p where ${where}`.execute(db)
  return rows[0]!.n
}

type Refs = Pick<QueryResult, 'pages' | 'users' | 'files'>

/**
 * Loads complete rows by id, in the given order: stored values, links, rollups and computed values in one statement.
 * The ids must come from a query that checked visibility.
 */
export async function loadRows(
  db: Db,
  prepared: Pick<Prepared, 'env' | 'nested' | 'conditions'>,
  ids: readonly string[],
): Promise<{ rows: Row[]; refs: Refs }> {
  if (ids.length === 0) return { rows: [], refs: { pages: {}, users: {}, files: {} } }
  const { env } = prepared
  const computed = env.schema.props.filter((p) => p.def.type === 'relation' || p.def.type === 'rollup')
  const extra = computed.map((prop, i) => {
    const field = fieldOf(env.schema, env.schema.databaseId, prop.id)!
    return sql`${jsonExpr(env, 'p', field)} as ${sql.ref(`v${i}`)}`
  })
  let childCount: Sql = sql`null::int`
  if (prepared.nested) {
    const children = prepared.nested.children('p')
    childCount = sql`(select count(*)::int from ${children.from} where ${and(prepared.conditions(children.page, false))})`
  }
  const { rows } = await sql<RawRow>`
    select p.id, p.title, p.icon, p.cover, p.properties, p.row_number, p.created_at, p.updated_at, p.created_by,
      p.updated_by, ${childCount} as child_count ${extra.length ? sql`, ${sql.join(extra)}` : sql``}
    from unnest(${ids as string[]}::uuid[]) with ordinality as wanted(id, n) join pages p on p.id = wanted.id
    order by wanted.n`.execute(db)
  const pageIds = new Set<string>()
  const userIds = new Set<string>()
  const fileIds = new Set<string>()
  const out: Row[] = rows.map((raw) => {
    const properties: Row['properties'] = {}
    for (const prop of env.schema.props) {
      const index = computed.indexOf(prop)
      const value = index >= 0 ? raw[`v${index}`] : raw.properties[prop.id]
      switch (prop.def.type) {
        case 'relation':
          for (const id of value as string[]) pageIds.add(id)
          properties[prop.id] = value as string[]
          break
        case 'rollup':
          properties[prop.id] = value as Row['properties'][string]
          break
        case 'unique_id':
          properties[prop.id] = raw.row_number
          break
        case 'created_time':
          properties[prop.id] = raw.created_at.toISOString()
          break
        case 'edited_time':
          properties[prop.id] = raw.updated_at.toISOString()
          break
        case 'created_by':
        case 'edited_by': {
          const id = prop.def.type === 'created_by' ? raw.created_by : raw.updated_by
          if (id) userIds.add(id)
          properties[prop.id] = id
          break
        }
        case 'checkbox':
          properties[prop.id] = value === true
          break
        case 'date': {
          // Stored dates always have an `end`; data written by other means may lack it.
          const date = value as { start?: unknown; end?: unknown } | null | undefined
          properties[prop.id] =
            date && typeof date.start === 'string'
              ? { start: date.start, end: typeof date.end === 'string' ? date.end : null }
              : null
          break
        }
        default: {
          if (prop.def.type === 'person' && Array.isArray(value)) for (const id of value) userIds.add(id as string)
          if (prop.def.type === 'files' && Array.isArray(value)) for (const id of value) fileIds.add(id as string)
          properties[prop.id] = (value ?? null) as Row['properties'][string]
        }
      }
    }
    return {
      id: raw.id,
      title: raw.title,
      icon: raw.icon,
      cover: raw.cover,
      properties,
      createdAt: raw.created_at.toISOString(),
      updatedAt: raw.updated_at.toISOString(),
      ...(raw.child_count === null ? {} : { childCount: raw.child_count }),
    }
  })
  return { rows: out, refs: await loadRefs(db, pageIds, userIds, fileIds, ids) }
}

async function loadRefs(
  db: Db,
  pageIds: Set<string>,
  userIds: Set<string>,
  fileIds: Set<string>,
  rowIds: readonly string[],
): Promise<Refs> {
  const refs: Refs = { pages: {}, users: {}, files: {} }
  if (pageIds.size) {
    // The ids come from link queries that already left out what the reader may not see.
    const pages = await db
      .selectFrom('pages')
      .select(['id', 'title', 'icon'])
      .where('id', 'in', [...pageIds])
      .execute()
    for (const page of pages) refs.pages[page.id] = page
  }
  if (userIds.size) {
    const users = await db
      .selectFrom('users')
      .select(['id', 'name', 'kind', 'avatar_url'])
      .where('id', 'in', [...userIds])
      .execute()
    for (const user of users)
      refs.users[user.id] = { id: user.id, name: user.name, kind: user.kind, avatarUrl: user.avatar_url }
  }
  if (fileIds.size) {
    const files = await db
      .selectFrom('files')
      .select(['id', 'name', 'mime'])
      .where('id', 'in', [...fileIds])
      .where('page_id', 'in', [...rowIds])
      .execute()
    for (const file of files) refs.files[file.id] = file
  }
  return refs
}

// Summary ------------------------------------------------------------------------------------------------------------

export async function summarize(db: Db, prepared: Prepared): Promise<DatabaseSummary> {
  const { env } = prepared
  const config = prepared.view?.config ?? parseViewConfig({})
  const where = and([...baseConditions(env, 'p'), ...prepared.conditions('p')])
  const columns = config.columns.flatMap((column) => {
    const field = column.aggregate ? fieldOf(env.schema, env.schema.databaseId, column.field) : null
    return field && column.aggregate ? [{ field, aggregate: column.aggregate }] : []
  })
  const aggregates = (grouped: boolean) =>
    columns.map(
      (c, i) => sql`${aggregateExpr(env, 'p', c.field, c.aggregate, grouped) ?? sql`null`} as ${sql.ref(`a${i}`)}`,
    )
  const totals = await sql<Record<string, unknown>>`
    select ${sql.join([sql`count(*)::int as total`, ...aggregates(false)])} from pages p where ${where}`.execute(db)
  const first = totals.rows[0]!
  const summary: DatabaseSummary = { total: first.total as number, aggregates: {}, groups: [] }
  columns.forEach((c, i) => {
    summary.aggregates[c.field.id] = (first[`a${i}`] as number | string | null) ?? null
  })

  const groupField = config.groupBy ? fieldOf(env.schema, env.schema.databaseId, config.groupBy) : null
  const keys = groupField ? groupKeys(env, 'p', groupField, config.groupMode) : null
  if (!groupField || !keys) return summary
  const { rows } = await sql<Record<string, unknown> & { key: string | null; count: number }>`
    select ${sql.join([sql`g.key`, sql`count(*)::int as count`, ...aggregates(true)])}
    from pages p cross join lateral ${keys} as g where ${where}
    group by g.key order by (g.key is null), min(g.ord), g.key`.execute(db)
  let groups: z.infer<typeof GroupSummary>[] = rows.map((row) => ({
    key: row.key,
    count: row.count,
    aggregates: Object.fromEntries(columns.map((c, i) => [c.field.id, (row[`a${i}`] as number | null) ?? null])),
  }))
  groups = withEmptyOptionGroups(
    groupField,
    config,
    groups,
    columns.map((c) => c.field.id),
  )
  summary.groups = orderGroups(groups, config.groupOrder)
  return summary
}

/**
 * Options without rows still form a group, in the order of the options, unless empty groups are hidden. The group of the
 * rows without a value is no option: it is there only while it holds rows, as with every other kind of field.
 */
function withEmptyOptionGroups(
  field: Field,
  config: ViewConfig,
  groups: z.infer<typeof GroupSummary>[],
  aggregateIds: string[],
): z.infer<typeof GroupSummary>[] {
  if (field.kind !== 'option' && field.kind !== 'options') return groups
  const byGroup = field.prop?.def.type === 'status' && config.groupMode === 'group'
  const keys = byGroup ? [...STATUS_GROUPS] : optionsOf(field).map((option) => option.id)
  const found = new Map(groups.map((group) => [group.key, group]))
  const blank = (key: string | null) => ({
    key,
    count: 0,
    aggregates: Object.fromEntries(aggregateIds.map((id) => [id, null])),
  })
  const ordered = keys.map((key) => found.get(key) ?? blank(key))
  const rest = groups.filter((group) => group.key !== null && !keys.includes(group.key))
  const withoutValue = found.get(null)
  const all = [...ordered, ...rest, ...(withoutValue ? [withoutValue] : [])]
  return config.hideEmptyGroups ? all.filter((group) => group.count > 0) : all
}

function orderGroups<T extends { key: string | null }>(groups: T[], order: readonly string[]): T[] {
  if (order.length === 0) return groups
  const rank = (key: string | null) => {
    const index = key === null ? -1 : order.indexOf(key)
    return index === -1 ? order.length : index
  }
  return groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => rank(a.group.key) - rank(b.group.key) || a.index - b.index)
    .map((entry) => entry.group)
}

/** For one row, e.g. after a change: the row as a query would return it, also for templates. */
export async function loadRow(db: Db, actor: Actor, schema: Schema, pageId: string) {
  const env: Env = { actor, schema, timeZone: 'UTC', today: todayIn('UTC') }
  return loadRows(db, { env, nested: null, conditions: () => [] }, [pageId])
}
