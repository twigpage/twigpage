import type { CellValue, ResolvedDatabaseView } from '@twigpage/publisher'
import type { RollupValue, Row } from '@twigpage/schema/api'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import type { Db, PropertyRow } from '../db/index.ts'
import type { PageTarget } from './links.ts'

/** A view on a site shows at most this many rows; more would make a page nobody reads. */
export const MAX_VIEW_ROWS = 2000

/** Columns that name editors: never published. */
const EDITOR_TYPES = new Set(['created_by', 'edited_by'])

interface Option {
  id: string
  name: string
  color?: string
}

/** What a view needs to know about the published site, collected once per run and link-only part of the tree. */
export interface ViewContext {
  ctx: AppContext
  db: Db
  reader: Actor
  /** Published pages that the view may name: no link-only pages, except for a database in the same part. */
  named: ReadonlySet<string>
  titles: ReadonlyMap<string, string>
  userName: (id: string) => Promise<string | null>
  warn: (message: string) => void
  /** The page of this wiki an address points to. */
  target: (address: string) => PageTarget | null
  /** Text in place of a page that must not be named. */
  hiddenText: string
  /** Properties by database, cached for the run. */
  properties: Map<string, PropertyRow[]>
  fileNames: Map<string, string>
  /** Heading of the title column in the site's language. */
  titleColumn: string
}

async function propertiesOf(vc: ViewContext, databaseId: string): Promise<PropertyRow[]> {
  let props = vc.properties.get(databaseId)
  if (!props) {
    props = await vc.db
      .selectFrom('properties')
      .selectAll()
      .where('database_id', '=', databaseId)
      .where('deleted_at', 'is', null)
      .orderBy('position')
      .orderBy('id')
      .execute()
    vc.properties.set(databaseId, props)
  }
  return props
}

const optionsOf = (prop: PropertyRow): Option[] => {
  const options = (prop.config as { options?: unknown }).options
  return Array.isArray(options) ? (options as Option[]) : []
}

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)

/** Dates as stored: a day, or a day with time. The reader sees the time without seconds. */
function formatDate(value: unknown): string | null {
  const text = str(value)
  if (!text) return null
  return /T\d\d:\d\d/.test(text) ? text.slice(0, 16).replace('T', ' ') : text.slice(0, 10)
}

function dateRange(value: unknown): string | null {
  const date = value as { start?: unknown; end?: unknown } | null
  if (!date || typeof date !== 'object') return null
  const start = formatDate(date.start)
  const end = formatDate(date.end)
  return start ? (end && end !== start ? `${start} – ${end}` : start) : null
}

function formatNumber(value: number, prop: PropertyRow): CellValue {
  const format = (prop.config as { format?: string }).format
  if (format === 'percent') return `${Number((value * 100).toFixed(10))} %`
  return value
}

const pageCell = (vc: ViewContext, pageId: string) => ({ text: vc.titles.get(pageId) ?? '', pageId })

async function plainValue(vc: ViewContext, prop: PropertyRow, value: unknown): Promise<CellValue> {
  if (value === null || value === undefined) return null
  switch (prop.type) {
    case 'text':
    case 'phone':
      return str(value)
    case 'url': {
      const page = str(value) ? vc.target(value as string) : null
      if (page) return vc.named.has(page.pageId) ? pageCell(vc, page.pageId) : vc.hiddenText
      return str(value) ? { text: value as string, href: value as string } : null
    }
    case 'email':
      return str(value) ? { text: value as string, href: `mailto:${value as string}` } : null
    case 'number':
      return typeof value === 'number' ? formatNumber(value, prop) : null
    case 'checkbox':
      return value === true
    case 'select':
    case 'status': {
      const option = optionsOf(prop).find((o) => o.id === value)
      return option ? { text: option.name, ...(option.color ? { color: option.color } : {}) } : null
    }
    case 'multi_select': {
      const options = optionsOf(prop)
      return (Array.isArray(value) ? value : []).flatMap((id) => {
        const option = options.find((o) => o.id === id)
        return option ? [{ text: option.name, ...(option.color ? { color: option.color } : {}) }] : []
      })
    }
    case 'date':
      return dateRange(value)
    case 'person': {
      const names: string[] = []
      for (const id of Array.isArray(value) ? value : []) {
        const name = typeof id === 'string' ? await vc.userName(id) : null
        if (name) names.push(name)
      }
      return names
    }
    case 'files':
      return (Array.isArray(value) ? value : []).flatMap((id) => {
        const name = typeof id === 'string' ? vc.fileNames.get(id) : undefined
        return name ? [name] : []
      })
    case 'relation':
      // Only pages the view may name; the others are not even counted.
      return (Array.isArray(value) ? value : []).flatMap((id) =>
        typeof id === 'string' && vc.named.has(id) ? [pageCell(vc, id)] : [],
      )
    case 'unique_id':
      return typeof value === 'number' ? `${(prop.config as { prefix?: string }).prefix ?? ''}${value}` : null
    case 'created_time':
    case 'edited_time':
      return formatDate(value)
    default:
      return null
  }
}

/** A rollup over linked pages: computed for the reader, so it counts only pages the view may name. */
async function rollupValue(
  vc: ViewContext,
  prop: PropertyRow,
  value: unknown,
  all: PropertyRow[],
): Promise<CellValue | undefined> {
  const config = prop.config as { relationId?: string; propertyId?: string }
  const relation = all.find((p) => p.id === config.relationId)
  const targetDb = (relation?.config as { databaseId?: string } | undefined)?.databaseId
  if (!relation || !targetDb) return undefined
  let target: PropertyRow | null = null
  if (config.propertyId !== 'title') {
    target = (await propertiesOf(vc, targetDb)).find((p) => p.id === config.propertyId) ?? null
    // A rollup of an internal property would publish it through the back door.
    if (!target || target.internal || EDITOR_TYPES.has(target.type)) return undefined
  }
  const rollup = value as RollupValue | null
  if (!rollup || typeof rollup !== 'object') return null
  if (rollup.kind === 'number') return rollup.value
  if (rollup.kind === 'date') return dateRange(rollup.value)
  const out: CellValue[] = []
  for (const item of rollup.values) {
    if (target === null) {
      if (typeof item === 'string') out.push(item)
      continue
    }
    const converted = await plainValue(vc, target, item)
    if (Array.isArray(converted)) out.push(...converted)
    else if (converted !== null) out.push(converted)
  }
  return out
}

/** Columns a reader may see, in the order of the view, the title always first. */
function columnsOf(props: PropertyRow[], configured: readonly { field: string }[]): PropertyRow[] {
  const allowed = props.filter((p) => !p.internal && !EDITOR_TYPES.has(p.type))
  if (configured.length === 0) return allowed
  const byId = new Map(allowed.map((p) => [p.id, p]))
  return configured.flatMap((column) => {
    const prop = byId.get(column.field)
    return prop ? [prop] : []
  })
}

/**
 * Rows of a view as an anonymous reader of the site sees them: with the view's filter and sorting, only published
 * rows, and only properties that are neither internal nor names of editors.
 */
export async function resolveView(
  vc: ViewContext,
  databaseId: string,
  viewId: string,
  pageTitle: string,
): Promise<ResolvedDatabaseView | null> {
  let result: { view: { name: string; config: { columns: { field: string }[] } }; rows: Row[]; truncated: boolean }
  try {
    result = await vc.ctx.databases.viewRows(vc.db, vc.reader, databaseId, viewId, MAX_VIEW_ROWS)
  } catch (error) {
    if ((error as { code?: string }).code === 'not_found') return null
    throw error
  }
  const props = await propertiesOf(vc, databaseId)
  const columns = columnsOf(props, result.view.config.columns)
  const rows = result.rows.filter((row) => vc.named.has(row.id))
  if (result.truncated) vc.warn(`${pageTitle}: A database view shows only its first ${MAX_VIEW_ROWS} rows.`)

  const fileIds = rows.flatMap((row) =>
    columns.filter((c) => c.type === 'files').flatMap((c) => (row.properties[c.id] as string[] | null) ?? []),
  )
  const unknownFiles = fileIds.filter((id) => !vc.fileNames.has(id))
  if (unknownFiles.length) {
    // Only files that belong to the row itself, as in the app.
    const files = await vc.db
      .selectFrom('files')
      .select(['id', 'name', 'page_id'])
      .where('id', 'in', unknownFiles)
      .execute()
    for (const file of files) if (file.page_id && vc.named.has(file.page_id)) vc.fileNames.set(file.id, file.name)
  }

  const resolvedRows: ResolvedDatabaseView['rows'][number][] = []
  for (const row of rows) {
    const values: Record<string, CellValue> = {}
    for (const prop of columns) {
      const value = row.properties[prop.id]
      const cell =
        prop.type === 'rollup' ? await rollupValue(vc, prop, value, props) : await plainValue(vc, prop, value)
      if (cell !== undefined) values[prop.id] = cell
    }
    resolvedRows.push({ pageId: row.id, title: row.title, values })
  }
  return {
    databaseId,
    viewId,
    title: result.view.name,
    columns: [{ id: 'title', name: vc.titleColumn }, ...columns.map((c) => ({ id: c.id, name: c.name }))],
    rows: resolvedRows,
  }
}
