import {
  CreateView,
  changeColumns,
  changeGroups,
  type Filter,
  MAX_VIEW_COLUMNS,
  type PropertyType,
  UpdateView,
  type View,
  ViewConfig,
  type ViewType,
} from '@twigpage/schema/api'
import { leftovers, todayIn } from '@twigpage/schema/values'
import { sql } from 'kysely'
import type { z } from 'zod'
import { badRequest, conflict, notFound } from '../core/errors.ts'
import { newId } from '../core/ids.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import { type Env, fieldOf } from './fields.ts'
import { compileFilter } from './filter.ts'
import { holdSchema, lockSchema } from './locks.ts'
import { loadSchema, type Prop, type Schema } from './model.ts'
import { positionAfter } from './positions.ts'
import { parseViewConfig } from './query.ts'
import { groupKeys, sortKey } from './sorting.ts'

/** Saved views. Changing them needs `edit` on the database, like the schema: a view is shared by everyone. */

type ViewRow = { id: string; database_id: string; name: string; type: string; config: unknown }

export const toView = (row: ViewRow): View => ({
  id: row.id,
  databaseId: row.database_id,
  name: row.name,
  type: row.type as View['type'],
  config: parseViewConfig(row.config),
})

export async function listViews(db: Db, databaseId: string): Promise<View[]> {
  const rows = await db
    .selectFrom('views')
    .selectAll()
    .where('database_id', '=', databaseId)
    .orderBy(sql`position collate "C"`)
    .orderBy('id')
    .execute()
  return rows.map(toView)
}

const column = (field: string): ViewConfig['columns'][number] => ({ field, width: null, wrap: false, aggregate: null })

/** Kept out of new views: the system values that every row has. They can be shown on purpose. */
const SYSTEM_TYPES: readonly PropertyType[] = ['created_time', 'created_by', 'edited_time', 'edited_by']
/** Shown on new cards (board, gallery): the kinds that say most about a row at a glance. */
const CARD_TYPES: readonly PropertyType[] = ['status', 'select', 'person', 'date', 'multi_select']
const CARD_PROPERTIES = 3

/** Whether a new property appears in the table views by itself. */
export const shownByDefault = (prop: Prop): boolean => !prop.internal && !SYSTEM_TYPES.includes(prop.def.type)

/**
 * Columns for a new view. A table shows the title and every property except the system ones; cards (board, gallery)
 * show the title and a few useful properties, preferring the kinds in `CARD_TYPES` and leaving out the board's
 * grouping; list, calendar and timeline show only the title.
 */
export const defaultColumns = (schema: Schema, type: ViewType, groupBy?: string | null): ViewConfig['columns'] => {
  const shown = schema.props.filter(shownByDefault)
  if (type === 'table') return [column('title'), ...shown.map((prop) => column(prop.id))]
  if (type !== 'board' && type !== 'gallery') return [column('title')]
  const useful = CARD_TYPES.flatMap((kind) => shown.filter((prop) => prop.def.type === kind && prop.id !== groupBy))
  return [column('title'), ...useful.slice(0, CARD_PROPERTIES).map((prop) => column(prop.id))]
}

/**
 * Adds a new property as the last column of every table view of its database. Views that are full stay as they are: one
 * column more would make their whole configuration invalid.
 */
export async function showInTables(tx: Tx, databaseId: string, prop: Prop): Promise<void> {
  if (!shownByDefault(prop)) return
  const tables = await tx.db
    .selectFrom('views')
    .select(['id', 'config'])
    .where('database_id', '=', databaseId)
    .where('type', '=', 'table')
    .orderBy('id')
    .forUpdate()
    .execute()
  for (const view of tables) {
    const config = parseViewConfig(view.config)
    if (config.columns.length >= MAX_VIEW_COLUMNS || config.columns.some((c) => c.field === prop.id)) continue
    const columns = [...config.columns, column(prop.id)]
    await tx.db
      .updateTable('views')
      .set({ config: JSON.stringify({ ...config, columns }) })
      .where('id', '=', view.id)
      .execute()
  }
}

function checkField(schema: Schema, field: string): void {
  if (!fieldOf(schema, schema.databaseId, field)) throw badRequest(`Unknown field ${field}.`, { field })
}

/**
 * Checks the parts of a config that a request sets. Stored views that refer to deleted properties keep working (those
 * parts are ignored), but a new reference must exist.
 */
function checkConfig(
  schema: Schema,
  config: Partial<ViewConfig>,
  actorEnv: Omit<Env, 'schema'>,
  before?: ViewConfig,
): void {
  const env: Env = { ...actorEnv, schema }
  const known = (field: string) => checkField(schema, field)
  if (config.filter) compileFilter(config.filter as Filter, env, 'p', 'strict', leftovers(before?.filter))
  for (const sort of config.sorts ?? []) {
    known(sort.field)
    if (!sortKey(env, 'p', fieldOf(schema, schema.databaseId, sort.field)!))
      throw badRequest(`Cannot sort by ${sort.field}.`)
  }
  if (config.groupBy) {
    known(config.groupBy)
    if (!groupKeys(env, 'p', fieldOf(schema, schema.databaseId, config.groupBy)!, config.groupMode ?? 'value'))
      throw badRequest(`Cannot group by ${config.groupBy}.`)
  }
  for (const column of config.columns ?? []) known(column.field)
  for (const field of [config.dateField, config.endDateField]) {
    if (!field) continue
    const found = fieldOf(schema, schema.databaseId, field)
    if (found?.kind !== 'date') throw badRequest(`${field} is not a date property.`)
  }
}

export async function createView(tx: Tx, databaseId: string, raw: unknown): Promise<View> {
  const parsed = CreateView.safeParse(raw)
  if (!parsed.success) throw badRequest('The view is not valid.', parsed.error.issues)
  const input = parsed.data
  await lockSchema(tx, databaseId)
  const schema = await loadSchema(tx.db, databaseId)
  checkConfig(schema, input.config, { actor: tx.actor, timeZone: 'UTC', today: todayIn('UTC') })
  const config = ViewConfig.parse({
    ...input.config,
    columns: input.config.columns?.length
      ? input.config.columns
      : defaultColumns(schema, input.type, input.config.groupBy),
  })
  const row = await tx.db
    .insertInto('views')
    .values({
      id: newId(),
      database_id: databaseId,
      name: input.name,
      type: input.type,
      config: JSON.stringify(config),
      position: await positionAfter(tx.db, 'views', databaseId),
      created_by: tx.actor.userId,
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  await tx.emit('database.changed', { databaseId })
  return toView(row)
}

/**
 * Only what `input` names changes. The view is read again under its lock, so that simultaneous changes of different
 * settings are all kept.
 */
export async function updateView(tx: Tx, viewId: string, input: z.output<typeof UpdateView>): Promise<View> {
  const { database_id: databaseId } = await findView(tx.db, viewId)
  if (input.after !== undefined) await lockSchema(tx, databaseId)
  const schema = await holdSchema(tx, databaseId)
  const row = await tx.db.selectFrom('views').selectAll().where('id', '=', viewId).forUpdate().executeTakeFirst()
  if (!row) throw notFound('View')
  const set: Record<string, unknown> = {}
  if (input.name !== undefined) set.name = input.name
  if (input.type !== undefined) set.type = input.type
  if (input.config || input.columns || input.groups) set.config = JSON.stringify(changedConfig(tx, schema, row, input))
  // Last, because it can give every view of the database a new position.
  if (input.after !== undefined) set.position = await positionAfter(tx.db, 'views', databaseId, input.after, viewId)
  const updated = Object.keys(set).length
    ? await tx.db.updateTable('views').set(set).where('id', '=', viewId).returningAll().executeTakeFirstOrThrow()
    : row
  await tx.emit('database.changed', { databaseId })
  return toView(updated)
}

function changedConfig(tx: Tx, schema: Schema, row: ViewRow, input: z.output<typeof UpdateView>): ViewConfig {
  const before = parseViewConfig(row.config)
  const env = { actor: tx.actor, timeZone: 'UTC', today: todayIn('UTC') }
  if (input.config) checkConfig(schema, input.config, env, before)
  for (const { field, shown } of input.columns ?? []) if (shown) checkField(schema, field)
  // Keys that are given replace the stored ones; the rest stays.
  const config = ViewConfig.parse({ ...before, ...input.config })
  if (input.columns) config.columns = changeColumns(config.columns, input.columns)
  if (input.groups) config.hiddenGroups = changeGroups(config.hiddenGroups, input.groups)
  const checked = ViewConfig.safeParse(config)
  if (!checked.success) throw badRequest('The view has too many columns or hidden groups.', checked.error.issues)
  return checked.data
}

export async function deleteView(tx: Tx, row: ViewRow): Promise<void> {
  // Locked, so that two people deleting the last two views at once cannot both succeed.
  await lockSchema(tx, row.database_id)
  const { count } = await tx.db
    .selectFrom('views')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('database_id', '=', row.database_id)
    .executeTakeFirstOrThrow()
  if (Number(count) <= 1) throw conflict('A database keeps at least one view.')
  await tx.db.deleteFrom('views').where('id', '=', row.id).execute()
  await tx.emit('database.changed', { databaseId: row.database_id })
}

export async function findView(db: Db, viewId: string): Promise<ViewRow> {
  const row = await db.selectFrom('views').selectAll().where('id', '=', viewId).executeTakeFirst()
  if (!row) throw notFound('View')
  return row
}

export const UpdateViewInput = UpdateView
