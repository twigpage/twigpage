import {
  BulkResult,
  BulkRows,
  ConversionPreview,
  CreateDatabase,
  CreateTemplate,
  CreateView,
  cursorPage,
  Database,
  DatabaseSummary,
  Id,
  ImportResult,
  Ok,
  PreviewConversion,
  Property,
  PropertyLogEntry,
  type PropertyValue,
  QueryResult,
  RelatedPage,
  RepeatHeaders,
  RowResult,
  UpdateDatabase,
  UpdateProperty,
  UpdateView,
  View,
} from '@twigpage/schema/api'
import { toCsv } from '@twigpage/schema/csv'
import { type Selectable, sql } from 'kysely'
import { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { AppError, badRequest, notFound } from '../core/errors.ts'
import { isUuid } from '../core/ids.ts'
import { isRepeated } from '../core/repeated.ts'
import type { Api } from '../core/routes.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import type { DB } from '../db/types.ts'
import { createPage, trashPage } from '../pages/index.ts'
import { lockTree } from '../pages/lock.ts'
import { pageAccess, requirePage, visible } from '../permissions/index.ts'
import { changeRow, holdForChange, namedFields } from './change.ts'
import { exportValue } from './csv.ts'
import { importCsv } from './importer.ts'
import { visiblePageIds } from './links.ts'
import { loadSchema, type Prop, toApiProperty } from './model.ts'
import {
  createProperty,
  deleteProperty,
  previewConversion,
  requireDatabase,
  restoreProperty,
  updateProperty,
} from './properties.ts'
import { loadRow, prepare, queryRows, summarize } from './query.ts'
import { createSchema, databaseView } from './service.ts'
import { createView, deleteView, findView, listViews, updateView } from './views.ts'

const DatabaseParams = z.object({ id: Id })
const PropertyParams = z.object({ id: Id, propertyId: z.string().regex(/^[a-z0-9]{4,12}$/) })
const MAX_CSV_BYTES = 10 * 1024 * 1024

async function requireRow(tx: Tx, databaseId: string, pageId: string): Promise<void> {
  const { page } = await requirePage(tx.db, tx.actor, pageId, 'view')
  if (page.database_id !== databaseId) throw badRequest('The page is not a row of this database.')
}

/** Says in which of many rows a change was refused. */
const inRow = (error: unknown, pageId: string) =>
  error instanceof AppError
    ? new AppError(error.code, error.message, { ...(error.details as object | undefined), pageId })
    : error

export function databaseRoutes(api: Api, ctx: AppContext): void {
  const { db } = ctx

  api.post('/databases', { schema: { body: CreateDatabase, response: { 200: Database } } }, async (request) => {
    const input = request.body
    const id = await ctx.transaction(request.actor, async (tx) => {
      const page = await createPage(tx, ctx, {
        spaceId: input.spaceId,
        parentId: input.parentId,
        title: input.title,
        icon: input.icon,
        kind: 'database',
      })
      await createSchema(tx, page.id)
      for (const property of input.properties) await createProperty(tx, page.id, property)
      return page.id
    })
    return databaseView(db, request.actor, id)
  })

  api.get('/databases/:id', { schema: { params: DatabaseParams, response: { 200: Database } } }, async (request) =>
    databaseView(db, request.actor, request.params.id),
  )

  api.patch(
    '/databases/:id',
    { schema: { params: DatabaseParams, body: UpdateDatabase, response: { 200: Database } } },
    async (request) => {
      const { id } = request.params
      await ctx.transaction(request.actor, async (tx) => {
        await requireDatabase(tx.db, tx.actor, id, 'edit')
        const templateId = request.body.defaultTemplateId
        if (templateId === undefined) return
        if (templateId) {
          const { page } = await requirePage(tx.db, tx.actor, templateId, 'view')
          if (page.database_id !== id || !page.is_template)
            throw badRequest('This page is no template of the database.')
        }
        await tx.db
          .updateTable('databases')
          .set({ default_template_id: templateId })
          .where('page_id', '=', id)
          .execute()
        await tx.emit('database.changed', { databaseId: id })
      })
      return databaseView(db, request.actor, id)
    },
  )

  api.post(
    '/databases/:id/templates',
    { schema: { params: DatabaseParams, body: CreateTemplate, response: { 200: RelatedPage } } },
    async (request) => {
      const { id } = request.params
      return ctx.transaction(request.actor, async (tx) => {
        const { page } = await requireDatabase(tx.db, tx.actor, id, 'edit')
        const template = await createPage(tx, ctx, {
          spaceId: page.space_id,
          parentId: id,
          title: request.body.title,
          icon: request.body.icon,
          isTemplate: true,
        })
        await tx.emit('database.changed', { databaseId: id })
        return { id: template.id, title: template.title, icon: template.icon }
      })
    },
  )

  // Properties -------------------------------------------------------------------------------------------------------

  api.post(
    '/databases/:id/properties',
    // The body is checked by `createProperty`, which also reports the details of a refused definition.
    { schema: { params: DatabaseParams, body: z.unknown(), response: { 200: Property } } },
    async (request) =>
      ctx.transaction(request.actor, async (tx) => {
        await requireDatabase(tx.db, tx.actor, request.params.id, 'edit')
        return toApiProperty(await createProperty(tx, request.params.id, request.body))
      }),
  )

  api.get(
    '/databases/:id/deleted-properties',
    { schema: { params: DatabaseParams, response: { 200: z.array(Property) } } },
    async (request) => {
      await requireDatabase(db, request.actor, request.params.id, 'view')
      const schema = await loadSchema(db, request.params.id)
      return [...schema.all.values()].filter((p) => p.deletedAt).map(toApiProperty)
    },
  )

  api.patch(
    '/databases/:id/properties/:propertyId',
    // Parsed in the handler: zod fills in defaults of missing config keys, and `givenConfigKeys` needs the raw body.
    { schema: { params: PropertyParams, body: z.unknown(), response: { 200: Property } } },
    async (request) =>
      ctx.transaction(request.actor, async (tx) => {
        const parsed = UpdateProperty.safeParse(request.body)
        if (!parsed.success) throw badRequest('The change is not valid.', parsed.error.issues)
        await requireDatabase(tx.db, tx.actor, request.params.id, 'edit')
        const { prop } = await updateProperty(
          tx,
          request.params.id,
          request.params.propertyId,
          parsed.data,
          givenConfigKeys(request.body),
        )
        return toApiProperty(prop)
      }),
  )

  api.delete(
    '/databases/:id/properties/:propertyId',
    { schema: { params: PropertyParams, response: { 200: Ok } } },
    async (request) => {
      await ctx.transaction(request.actor, async (tx) => {
        await requireDatabase(tx.db, tx.actor, request.params.id, 'edit')
        await deleteProperty(tx, request.params.id, request.params.propertyId)
      })
      return { ok: true as const }
    },
  )

  api.post(
    '/databases/:id/properties/:propertyId/restore',
    { schema: { params: PropertyParams, response: { 200: Property } } },
    async (request) =>
      ctx.transaction(request.actor, async (tx) => {
        await requireDatabase(tx.db, tx.actor, request.params.id, 'edit')
        return toApiProperty(await restoreProperty(tx, request.params.id, request.params.propertyId))
      }),
  )

  api.post(
    '/databases/:id/properties/:propertyId/preview',
    { schema: { params: PropertyParams, body: z.unknown(), response: { 200: ConversionPreview } } },
    async (request) =>
      // A transaction only for the row locks of the preview's reading; nothing is written.
      ctx.transaction(request.actor, async (tx) => {
        const parsed = PreviewConversion.safeParse(request.body)
        if (!parsed.success) throw badRequest('The definition is not valid.', parsed.error.issues)
        await requireDatabase(tx.db, tx.actor, request.params.id, 'edit')
        return previewConversion(
          tx,
          request.params.id,
          request.params.propertyId,
          parsed.data.definition,
          givenConfigKeys(request.body),
        )
      }),
  )

  // Views ------------------------------------------------------------------------------------------------------------

  api.get(
    '/databases/:id/views',
    { schema: { params: DatabaseParams, response: { 200: z.array(View) } } },
    async (request) => {
      await requireDatabase(db, request.actor, request.params.id, 'view')
      return listViews(db, request.params.id)
    },
  )

  api.post(
    '/databases/:id/views',
    { schema: { params: DatabaseParams, body: CreateView, response: { 200: View } } },
    async (request) =>
      ctx.transaction(request.actor, async (tx) => {
        await requireDatabase(tx.db, tx.actor, request.params.id, 'edit')
        return createView(tx, request.params.id, request.body)
      }),
  )

  api.patch(
    '/views/:id',
    { schema: { params: DatabaseParams, body: UpdateView, response: { 200: View } } },
    async (request) =>
      ctx.transaction(request.actor, async (tx) => {
        const { id } = await viewFor(tx.db, request.actor, request.params.id)
        return updateView(tx, id, request.body)
      }),
  )

  api.delete('/views/:id', { schema: { params: DatabaseParams, response: { 200: Ok } } }, async (request) => {
    await ctx.transaction(request.actor, async (tx) => {
      const row = await viewFor(tx.db, request.actor, request.params.id)
      await deleteView(tx, row)
    })
    return { ok: true as const }
  })

  // Values -----------------------------------------------------------------------------------------------------------

  const readRow = async (actor: Actor, pageId: string): Promise<RowResult> => {
    const { page } = await requirePage(db, actor, pageId, 'view')
    if (!page.database_id) throw notFound('Row')
    const { rows, refs } = await loadRow(db, actor, await loadSchema(db, page.database_id), pageId)
    if (!rows[0]) throw notFound('Row')
    return { row: rows[0], ...refs }
  }

  api.patch(
    '/pages/:id/properties',
    { schema: { params: DatabaseParams, headers: RepeatHeaders, body: z.unknown(), response: { 200: RowResult } } },
    async (request) => {
      await ctx.transaction(request.actor, async (tx) => {
        if (!(await isRepeated(tx, request.headers))) await changeRow(tx, request.params.id, request.body)
      })
      return readRow(request.actor, request.params.id)
    },
  )

  // One row with its references, for the property panel of a row page and for refreshing a single row.
  api.get('/pages/:id/row', { schema: { params: DatabaseParams, response: { 200: RowResult } } }, (request) =>
    readRow(request.actor, request.params.id),
  )

  api.get(
    '/pages/:id/property-log',
    {
      schema: {
        params: DatabaseParams,
        querystring: z.object({
          cursor: z.string().max(200).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: { 200: cursorPage(PropertyLogEntry) },
      },
    },
    async (request) => propertyLog(ctx, request.actor, request.params.id, request.query.cursor, request.query.limit),
  )

  // Queries ----------------------------------------------------------------------------------------------------------

  api.post(
    '/databases/:id/query',
    {
      config: { readOnly: true },
      schema: { params: DatabaseParams, body: z.unknown(), response: { 200: QueryResult } },
    },
    async (request) => queryRows(db, await prepare(db, request.actor, request.params.id, request.body ?? {})),
  )

  api.post(
    '/databases/:id/summary',
    {
      config: { readOnly: true },
      schema: { params: DatabaseParams, body: z.unknown(), response: { 200: DatabaseSummary } },
    },
    async (request) => summarize(db, await prepare(db, request.actor, request.params.id, request.body ?? {})),
  )

  // Bulk, export, import ---------------------------------------------------------------------------------------------

  api.post(
    '/databases/:id/rows/bulk',
    { schema: { params: DatabaseParams, headers: RepeatHeaders, body: BulkRows, response: { 200: BulkResult } } },
    async (request) => {
      const { id } = request.params
      return ctx.transaction(request.actor, async (tx) => {
        await requireDatabase(tx.db, tx.actor, id, 'view')
        if (await isRepeated(tx, request.headers)) return { changed: 0, deleted: 0 }
        // All locks in the order that everybody keeps (see `lockTree`): rows one by one, only after the others.
        if (request.body.rows.some((row) => row.delete)) await lockTree(tx.db)
        const schemas = new Map([[id, await holdForChange(tx, id, namedFields(request.body.rows))]])
        let changed = 0
        let deleted = 0
        // Locking rows in a fixed order keeps two bulk changes of the same rows from deadlocking.
        const rows = [...request.body.rows].sort((a, b) => a.pageId.localeCompare(b.pageId))
        for (const row of rows) {
          try {
            await requireRow(tx, id, row.pageId)
            if (row.change && (await changeRow(tx, row.pageId, row.change, schemas)).fields.length) changed++
            if (row.delete) {
              await trashPage(tx, ctx, row.pageId)
              deleted++
            }
          } catch (error) {
            throw inRow(error, row.pageId)
          }
        }
        return { changed, deleted }
      })
    },
  )

  api.get(
    '/databases/:id/export.csv',
    { schema: { params: DatabaseParams, querystring: z.object({ viewId: Id.optional() }) } },
    async (request, reply) => {
      const csv = await exportCsv(ctx, request.actor, request.params.id, request.query.viewId)
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="${csv.name.replaceAll(/[^\w .-]/g, '_')}.csv"; filename*=UTF-8''${encodeURIComponent(csv.name)}.csv`,
        )
        .header('cache-control', 'no-store')
        .send(csv.text)
    },
  )

  api.register(async (plugin) => {
    // Its own scope, so that the CSV body parser applies to this route only.
    const scope = plugin as unknown as Api
    // Bytes, because the file may be in another encoding than UTF-8.
    scope.addContentTypeParser('text/csv', { parseAs: 'buffer', bodyLimit: MAX_CSV_BYTES }, (_request, body, done) =>
      done(null, body),
    )
    scope.post(
      '/databases/:id/import',
      { schema: { params: DatabaseParams, response: { 200: ImportResult } }, bodyLimit: MAX_CSV_BYTES },
      async (request) => {
        if (!Buffer.isBuffer(request.body)) throw badRequest('Send the CSV as text/csv.')
        const charset = /;\s*charset="?([^\s";]+)/i.exec(request.headers['content-type'] ?? '')?.[1]
        return importCsv(ctx, request.actor, request.params.id, { bytes: request.body, charset })
      },
    )
  })
}

/** Keys of `definition.config` that the request really contains. */
function givenConfigKeys(body: unknown): string[] {
  const config = (body as { definition?: { config?: unknown } } | null)?.definition?.config
  return config && typeof config === 'object' ? Object.keys(config) : []
}

async function viewFor(db: AppContext['db'], actor: Actor, viewId: string) {
  const row = await findView(db, viewId)
  // Somebody who may not see the database learns nothing about its views.
  if (!(await pageAccess(db, actor, row.database_id))) throw notFound('View')
  await requireDatabase(db, actor, row.database_id, 'edit')
  return row
}

type LogCursor = [string, string]
type LogRow = Selectable<DB['property_log']>

async function propertyLog(ctx: AppContext, actor: Actor, pageId: string, cursor: string | undefined, limit: number) {
  const { db } = ctx
  await requirePage(db, actor, pageId, 'view')
  let after: LogCursor | null = null
  if (cursor) {
    try {
      after = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as LogCursor
    } catch {
      throw badRequest('The cursor is not valid.')
    }
    if (!Array.isArray(after) || typeof after[0] !== 'string' || !Id.safeParse(after[1]).success)
      throw badRequest('The cursor is not valid.')
  }
  // Names of properties and what is in them belong to the database. Who sees only the row gets the changes of its title.
  const { rows } = await sql<LogRow & { at_text: string }>`
    select l.id, l.at, l.at::text as at_text, l.actor_id, l.agent, l.database_id, l.field, l.field_name, l.old_value,
      l.new_value from property_log l left join pages d on d.id = l.database_id
    where l.page_id = ${pageId}::uuid and (l.field = 'title' or ${visible(actor, 'view', 'd.access_root')})
      ${after ? sql`and (l.at, l.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
    order by l.at desc, l.id desc limit ${limit + 1}`.execute(db)
  const items = rows.slice(0, limit)
  const mayShow = await loggedLinks(db, actor, items)
  const clean = (item: LogRow, value: unknown): PropertyValue =>
    Array.isArray(value) ? (value as string[]).filter((id) => mayShow(item, id)) : ((value ?? null) as PropertyValue)
  const authors = await ctx.users.authors(items.map((item) => ({ userId: item.actor_id, agent: item.agent })))
  const last = items[items.length - 1]
  return {
    items: items.map((item, i) => ({
      id: item.id,
      at: item.at.toISOString(),
      author: authors[i]!,
      field: item.field,
      fieldName: item.field_name,
      oldValue: clean(item, item.old_value),
      newValue: clean(item, item.new_value),
    })),
    nextCursor:
      rows.length > limit && last ? Buffer.from(JSON.stringify([last.at_text, last.id])).toString('base64url') : null,
  }
}

/**
 * Which entries of logged lists a reader may see: links to pages hidden from them are left out, as everywhere. The type
 * of a property alone does not say which lists hold links: it can have been converted since.
 */
async function loggedLinks(
  db: Db,
  actor: Actor,
  items: readonly LogRow[],
): Promise<(item: LogRow, id: string) => boolean> {
  const { rows: relations } = await sql<{ database_id: string; id: string }>`
    select database_id, id from properties where type = 'relation' and (database_id, id) in (
      select * from unnest(${items.map((item) => item.database_id)}::uuid[], ${items.map((item) => item.field)}::text[])
    )`.execute(db)
  const links = new Set(relations.map((row) => `${row.database_id}:${row.id}`))
  const ids = items
    .flatMap((item) => [item.old_value, item.new_value])
    .flatMap((value) => (Array.isArray(value) ? value : []))
    .filter((id): id is string => typeof id === 'string' && isUuid(id))
  const shown = await visiblePageIds(db, actor, ids)
  const { rows: pages } = await sql<{ id: string }>`select id from pages where id = any(${ids}::uuid[])`.execute(db)
  const isPage = new Set(pages.map((row) => row.id))
  return (item, id) => shown.has(id) || !(links.has(`${item.database_id}:${item.field}`) || isPage.has(id))
}

async function exportCsv(
  ctx: AppContext,
  actor: Actor,
  databaseId: string,
  viewId: string | undefined,
): Promise<{ name: string; text: string }> {
  const { db } = ctx
  const { page } = await requireDatabase(db, actor, databaseId, 'view')
  let prepared = await prepare(db, actor, databaseId, { viewId, limit: 500 }, { flat: true })
  const { schema } = prepared.env
  const configured = prepared.view?.config.columns.map((c) => c.field) ?? []
  const shown = configured.length ? configured : schema.props.map((p) => p.id)
  // Every view shows the title, also one that does not list it. An import takes the first column for it otherwise.
  const fields = shown.includes('title') ? shown : ['title', ...shown]
  const columns = fields.flatMap((field): { field: string; name: string; prop: Prop | null }[] => {
    if (field === 'title') return [{ field, name: 'Title', prop: null }]
    const prop = schema.props.find((p) => p.id === field)
    return prop ? [{ field, name: prop.name, prop }] : []
  })
  const lines: (string | number | null)[][] = [columns.map((c) => c.name)]
  for (;;) {
    const result = await queryRows(db, prepared)
    for (const row of result.rows)
      lines.push(columns.map((c) => (c.prop ? exportValue(row.properties[c.field], c.prop.def, result) : row.title)))
    if (!result.nextCursor) break
    prepared = { ...prepared, cursor: result.nextCursor }
  }
  const name = (page.title || 'database').replaceAll(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 100) || 'database'
  return { name, text: toCsv(lines) }
}
