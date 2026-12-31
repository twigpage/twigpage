import type { Database, RelatedPage, Row, View } from '@twigpage/schema/api'
import { sql } from 'kysely'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { newId } from '../core/ids.ts'
import type { DatabaseService } from '../core/services.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import { visible } from '../permissions/index.ts'
import { changeRow, changeRows } from './change.ts'
import { keepSchemas, linkCopies } from './copies.ts'
import { lockSchemas } from './locks.ts'
import { loadSchema, type Schema, toApiProperty } from './model.ts'
import { createProperty, deleteProperty, requireDatabase, updateProperty } from './properties.ts'
import { loadView, prepare, queryRows } from './query.ts'
import { listViews } from './views.ts'

export function createDatabaseService(ctx: AppContext): DatabaseService {
  return {
    properties: (databaseId) =>
      ctx.db
        .selectFrom('properties')
        .selectAll()
        .where('database_id', '=', databaseId)
        .orderBy(sql`position collate "C"`)
        .orderBy('id')
        .execute(),
    changeProperties: async (tx, pageId, change) => {
      await changeRow(tx, pageId, change)
    },
    changeRows: async (tx, databaseId, rows) => {
      await changeRows(tx, databaseId, rows)
    },
    create: createSchema,
    newRows,
    initRow,
    copySchema,
    viewRows,
    lockSchemas,
    createProperty,
    updateProperty: async (tx, databaseId, propertyId, input) => {
      await updateProperty(tx, databaseId, propertyId, input)
    },
    deleteProperty,
    keepSchemas,
    linkCopies,
  }
}

/** All rows of a view, page by page, as `queryRows` returns them to the actor. */
async function viewRows(db: Db, actor: Actor, databaseId: string, viewId: string, max: number) {
  const view = await loadView(db, databaseId, viewId)
  const rows: Row[] = []
  let cursor: string | null = null
  do {
    const limit = Math.min(500, max + 1 - rows.length)
    const prepared = await prepare(db, actor, databaseId, { viewId, limit, cursor }, { flat: true })
    const result = await queryRows(db, prepared)
    rows.push(...result.rows)
    cursor = result.nextCursor
  } while (cursor && rows.length <= max)
  return {
    view: { id: view.id, databaseId, name: view.name, type: view.type as View['type'], config: view.config },
    rows: rows.slice(0, max),
    truncated: rows.length > max || cursor !== null,
  }
}

/** The database of a new page: a table view with the title column. Checks no permissions. */
export async function createSchema(tx: Tx, pageId: string): Promise<void> {
  await tx.db.insertInto('databases').values({ page_id: pageId }).execute()
  await tx.db
    .insertInto('views')
    .values({
      id: newId(),
      database_id: pageId,
      name: 'Table',
      type: 'table',
      config: JSON.stringify({ columns: [{ field: 'title', width: null, wrap: false, aggregate: null }] }),
      position: 'a0',
      created_by: tx.actor.userId,
    })
    .execute()
}

/** The values a new row starts with: the default status. Values it has already (from a template) are kept. */
function defaultsOf(schema: Schema, present: Record<string, unknown> = {}): Record<string, string> {
  const defaults: Record<string, string> = {}
  for (const prop of schema.props) {
    if (prop.def.type !== 'status' || present[prop.id] != null) continue
    const { options, defaultOptionId } = prop.def.config
    const option = defaultOptionId ?? options.find((o) => o.group === 'todo')?.id ?? null
    if (option) defaults[prop.id] = option
  }
  return defaults
}

async function takeNumbers(tx: Tx, databaseId: string, count: number): Promise<number[]> {
  const { rows } = await sql<{ next: number }>`update databases set next_row_number = next_row_number + ${count}::bigint
    where page_id = ${databaseId}::uuid returning next_row_number as next`.execute(tx.db)
  const first = rows[0]!.next - count
  return Array.from({ length: count }, (_, i) => first + i)
}

async function newRows(tx: Tx, databaseId: string, count: number) {
  const numbers = await takeNumbers(tx, databaseId, count)
  return { numbers, defaults: defaultsOf(await loadSchema(tx.db, databaseId)) }
}

/**
 * A new row gets the next number and the default status. Templates get no number: they are no rows. Values the page
 * has already (from a template) are kept.
 */
export async function initRow(tx: Tx, databaseId: string, pageId: string): Promise<void> {
  const page = await tx.db
    .selectFrom('pages')
    .select(['is_template', 'properties'])
    .where('id', '=', pageId)
    .executeTakeFirstOrThrow()
  if (!page.is_template) {
    const [number] = await takeNumbers(tx, databaseId, 1)
    await tx.db.updateTable('pages').set({ row_number: number! }).where('id', '=', pageId).execute()
  }
  const defaults = defaultsOf(await loadSchema(tx.db, databaseId), page.properties)
  if (Object.keys(defaults).length)
    await sql`update pages set properties = properties || ${JSON.stringify(defaults)}::jsonb where id = ${pageId}::uuid`.execute(
      tx.db,
    )
}

/**
 * Copies properties (with their ids, so that copied rows and views keep working) and views. Relations to other
 * databases become one-way, because the other side belongs to the original. Rows, templates and links are pages and
 * come with the copy of the pages.
 */
async function copySchema(tx: Tx, from: string, to: string): Promise<void> {
  await tx.db.insertInto('databases').values({ page_id: to }).execute()
  const props = await tx.db.selectFrom('properties').selectAll().where('database_id', '=', from).execute()
  for (const prop of props) {
    const config = { ...prop.config }
    if (prop.type === 'relation') {
      if (config.databaseId === from) config.databaseId = to
      else config.inverseId = null
    }
    await tx.db
      .insertInto('properties')
      .values({
        database_id: to,
        id: prop.id,
        name: prop.name,
        description: prop.description,
        type: prop.type,
        config: JSON.stringify(config),
        internal: prop.internal,
        position: prop.position,
        created_at: prop.created_at,
        deleted_at: prop.deleted_at,
      })
      .execute()
  }
  const views = await tx.db.selectFrom('views').selectAll().where('database_id', '=', from).execute()
  for (const view of views)
    await tx.db
      .insertInto('views')
      .values({
        id: newId(),
        database_id: to,
        name: view.name,
        type: view.type,
        config: JSON.stringify(view.config),
        position: view.position,
        created_by: tx.actor.userId,
      })
      .execute()
}

/** The database as the API shows it. Templates the actor may not see are left out. */
export async function databaseView(db: Db, actor: Actor, databaseId: string): Promise<Database> {
  const { page } = await requireDatabase(db, actor, databaseId, 'view')
  const schema = await loadSchema(db, databaseId)
  const record = await db.selectFrom('databases').selectAll().where('page_id', '=', databaseId).executeTakeFirst()
  const { rows: templates } = await sql<RelatedPage>`select id, title, icon from pages
    where database_id = ${databaseId}::uuid and is_template and deleted_at is null
      and ${visible(actor, 'view', 'pages.access_root')}
    order by position collate "C", id`.execute(db)
  const defaultTemplateId = record?.default_template_id ?? null
  return {
    id: page.id,
    title: page.title,
    icon: page.icon,
    properties: schema.props.map(toApiProperty),
    views: await listViews(db, databaseId),
    defaultTemplateId: templates.some((t) => t.id === defaultTemplateId) ? defaultTemplateId : null,
    templates,
  }
}
