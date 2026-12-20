import {
  BulkResult,
  type BulkRows,
  type ChangeProperties,
  ConversionPreview,
  type CreateProperty,
  Database,
  DatabaseSummary,
  ImportResult,
  Page,
  Property,
  type PropertyDefinition,
  PropertyLogEntry,
  type QueryDatabase,
  QueryResult,
  RelatedPage,
  RowResult,
  type UpdateView,
  View,
  type ViewConfig,
  type ViewType,
} from '@twigpage/schema/api'
import { z } from 'zod'
import { API_BASE, request, requestVoid, withCurrentToken } from '../api/client.ts'
import { ApiError } from '../api/errors.ts'
import { session } from '../api/session.ts'

const p = encodeURIComponent
const LogPage = z.object({ items: z.array(PropertyLogEntry), nextCursor: z.string().nullable() })

/** The database routes. Kept here instead of in the shared client, so the database screens own their part. */
export const dbApi = {
  database: (id: string, signal?: AbortSignal) => request('GET', `/databases/${p(id)}`, Database, { signal }),
  create: (body: {
    spaceId: string
    parentId: string | null
    title?: string
    icon?: string | null
    properties?: CreateProperty[]
  }) => request('POST', '/databases', Database, { body }),
  update: (id: string, body: { defaultTemplateId?: string | null }) =>
    request('PATCH', `/databases/${p(id)}`, Database, { body }),
  createTemplate: (id: string, body: { title?: string; icon?: string | null }) =>
    request('POST', `/databases/${p(id)}/templates`, RelatedPage, { body }),

  createProperty: (id: string, body: CreateProperty) =>
    request('POST', `/databases/${p(id)}/properties`, Property, { body }),
  updateProperty: (
    id: string,
    propertyId: string,
    body: {
      name?: string
      description?: string | null
      internal?: boolean
      definition?: PropertyDefinition
      /** The definition that the change started from. The server refuses the change if it is no longer that. */
      before?: PropertyDefinition
      confirmLoss?: boolean
      after?: string | null
    },
  ) => request('PATCH', `/databases/${p(id)}/properties/${p(propertyId)}`, Property, { body }),
  deleteProperty: (id: string, propertyId: string) =>
    requestVoid('DELETE', `/databases/${p(id)}/properties/${p(propertyId)}`),
  restoreProperty: (id: string, propertyId: string) =>
    request('POST', `/databases/${p(id)}/properties/${p(propertyId)}/restore`, Property),
  deletedProperties: (id: string) => request('GET', `/databases/${p(id)}/deleted-properties`, z.array(Property)),
  previewConversion: (id: string, propertyId: string, definition: PropertyDefinition) =>
    request('POST', `/databases/${p(id)}/properties/${p(propertyId)}/preview`, ConversionPreview, {
      body: { definition },
    }),

  createView: (id: string, body: { name: string; type: ViewType; config?: Partial<ViewConfig> }) =>
    request('POST', `/databases/${p(id)}/views`, View, { body }),
  updateView: (viewId: string, body: UpdateView) => request('PATCH', `/views/${p(viewId)}`, View, { body }),
  deleteView: (viewId: string) => requestVoid('DELETE', `/views/${p(viewId)}`),

  query: (id: string, body: QueryDatabase, signal?: AbortSignal) =>
    request('POST', `/databases/${p(id)}/query`, QueryResult, { body, signal }),
  summary: (id: string, body: QueryDatabase, signal?: AbortSignal) =>
    request('POST', `/databases/${p(id)}/summary`, DatabaseSummary, { body, signal }),
  row: (pageId: string, signal?: AbortSignal) => request('GET', `/pages/${p(pageId)}/row`, RowResult, { signal }),
  /** `key`: the same for every attempt of one change (see `RequestOptions`). */
  change: (pageId: string, body: ChangeProperties, key?: string) =>
    request('PATCH', `/pages/${p(pageId)}/properties`, RowResult, { body, key }),
  bulk: (id: string, body: BulkRows, key?: string) =>
    request('POST', `/databases/${p(id)}/rows/bulk`, BulkResult, { body, key }),
  log: (pageId: string, cursor?: string | null) =>
    request('GET', `/pages/${p(pageId)}/property-log`, LogPage, { query: { cursor: cursor ?? undefined, limit: 50 } }),
  createRow: (body: {
    id: string
    spaceId: string
    parentId: string
    title?: string
    properties?: ChangeProperties
    templateId?: string
  }) => request('POST', '/pages', Page, { body }),

  importCsv: (id: string, bytes: Uint8Array<ArrayBuffer>): Promise<ImportResult> =>
    withCurrentToken(() => importBytes(id, bytes)),
  exportUrl: (id: string, viewId: string | null) =>
    `${API_BASE}/databases/${p(id)}/export.csv${viewId ? `?viewId=${p(viewId)}` : ''}`,
}

async function importBytes(id: string, bytes: Uint8Array<ArrayBuffer>): Promise<ImportResult> {
  // The client's `request` sends JSON; the import takes the bytes of the file as they are.
  const response = await fetch(`${API_BASE}/databases/${p(id)}/import`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'text/csv',
      accept: 'application/json',
      ...(session.csrfToken ? { 'x-csrf-token': session.csrfToken } : {}),
    },
    body: bytes,
  })
  if (!response.ok) {
    let message = response.statusText
    let code: ConstructorParameters<typeof ApiError>[0] = response.status === 413 ? 'too_large' : 'bad_request'
    try {
      const body = (await response.json()) as { error?: { message?: string; code?: typeof code } }
      message = body.error?.message ?? message
      code = body.error?.code ?? code
    } catch {
      // Not JSON: the status says enough.
    }
    throw new ApiError(code, message, response.status)
  }
  return ImportResult.parse(await response.json())
}
