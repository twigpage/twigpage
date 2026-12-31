import type { ImportResult, PropertyDefinition, PropertyValue } from '@twigpage/schema/api'
import { decodeCsv } from '@twigpage/schema/csv'
import { cut } from '@twigpage/schema/values'
import { sql } from 'kysely'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { badRequest } from '../core/errors.ts'
import { lockTree } from '../core/locks.ts'
import type { PreparedDoc } from '../core/services.ts'
import type { Tx } from '../core/transaction.ts'
import { visible } from '../permissions/index.ts'
import { fromText, type Lookup, OptionSet } from './conversions.ts'
import { parseImport, readCsv } from './csv.ts'
import { lockSchema } from './locks.ts'
import { isReadOnly, loadSchema, type Prop } from './model.ts'
import { createProperty, requireDatabase } from './properties.ts'
import { MAX_TITLE } from './values.ts'

type Imported = Omit<ImportResult, 'encoding'>

interface Column {
  index: number
  header: string
  prop: Prop
  /** The options of the property, with those that cells have added. */
  options: OptionSet
}

/**
 * Imports rows from CSV. Columns are matched to properties by name (ignoring case); a column called "Title" (or else
 * the first column) becomes the title. Unknown columns become text properties. Cells are read like a type conversion
 * reads text, options that do not exist yet are created. A cell that cannot be read is left empty and reported.
 *
 * All or nothing, in one transaction. It holds the lock of the tree, and stored events wait for it as well, so reading
 * the file and building the documents comes before it.
 */
export async function importCsv(
  ctx: AppContext,
  actor: Actor,
  databaseId: string,
  file: { bytes: Uint8Array; charset: string | undefined },
): Promise<ImportResult> {
  await requireDatabase(ctx.db, actor, databaseId, 'edit')
  const { text, encoding, guessed } = readCsv(() => decodeCsv(file.bytes, file.charset))
  const [header, ...lines] = parseImport(text)
  if (!header) throw badRequest('The CSV is empty.')
  const docs = await ctx.docs.prepare(lines.map(() => ({})))
  const result = await ctx.transaction(actor, (tx) => importRows(ctx, tx, databaseId, header, lines, docs))
  return { ...result, encoding: { name: encoding, guessed } }
}

async function importRows(
  ctx: AppContext,
  tx: Tx,
  databaseId: string,
  header: readonly string[],
  lines: readonly (readonly string[])[],
  docs: readonly PreparedDoc[],
): Promise<Imported> {
  // In the order of `ctx.pages.create`, which changes the database while it holds the tree: otherwise both could wait
  // for each other.
  await lockTree(tx.db)
  await requireDatabase(tx.db, tx.actor, databaseId, 'edit')
  await lockSchema(tx, databaseId)

  const titleIndex = Math.max(
    0,
    header.findIndex((name) => name.trim().toLowerCase() === 'title'),
  )
  const result: Imported = { created: 0, createdProperties: [], ignoredColumns: [], rows: [] }
  const columns = await columnsFor(tx, databaseId, header, titleIndex, result)
  const rows = readRows(header, lines, titleIndex, columns, await lookupFor(tx, columns))

  // New options first, so that the values below refer to options that exist.
  for (const { prop, options } of columns) {
    const definition: PropertyDefinition = options.apply(prop.def)
    if (JSON.stringify(definition.config) === JSON.stringify(prop.def.config)) continue
    await tx.db
      .updateTable('properties')
      .set({ config: JSON.stringify(definition.config) })
      .where('database_id', '=', databaseId)
      .where('id', '=', prop.id)
      .execute()
  }

  const ids = await ctx.pages.createRows(tx, databaseId, rows, docs)
  result.created = ids.length
  result.rows = rows.map(({ line, problems }, i) => ({ line, pageId: ids[i]!, problems }))
  await tx.emit('database.changed', { databaseId })
  return result
}

/** Finds or creates the property of each column. */
async function columnsFor(
  tx: Tx,
  databaseId: string,
  header: readonly string[],
  titleIndex: number,
  result: Imported,
): Promise<Column[]> {
  const schema = await loadSchema(tx.db, databaseId)
  const columns: Column[] = []
  const used = new Set<string>()
  for (const [index, raw] of header.entries()) {
    if (index === titleIndex) continue
    const name = cut(raw.trim() || `Column ${index + 1}`, 200)
    const lower = name.toLowerCase()
    if (used.has(lower) || lower === 'title') {
      result.ignoredColumns.push(name)
      continue
    }
    used.add(lower)
    let prop = schema.props.find((p) => p.name.toLowerCase() === lower)
    if (prop && (isReadOnly(prop.def.type) || prop.def.type === 'files')) {
      result.ignoredColumns.push(name)
      continue
    }
    if (!prop) {
      prop = await createProperty(tx, databaseId, { name, type: 'text', config: {} })
      result.createdProperties.push({ id: prop.id, name: prop.name })
    }
    columns.push({ index, header: name, prop, options: new OptionSet(prop.def) })
  }
  return columns
}

interface ParsedRow {
  line: number
  title: string
  set: Record<string, PropertyValue>
  problems: { column: string; message: string }[]
}

/** Reads the cells as values of their columns and collects new options in the columns. */
function readRows(
  header: readonly string[],
  lines: readonly (readonly string[])[],
  titleIndex: number,
  columns: readonly Column[],
  { lookup, byTitle }: { lookup: Lookup; byTitle: Map<string, Map<string, string>> },
): ParsedRow[] {
  const readers = columns.map(({ prop: { def }, options }) => {
    const pagesByTitle = def.type === 'relation' ? (byTitle.get(def.config.databaseId) ?? new Map()) : new Map()
    const columnLookup = { ...lookup, pagesByTitle }
    // Columns with people, options or links repeat the same few texts in thousands of rows.
    const known = new Map<string, ReturnType<typeof fromText>>()
    return (cell: string) => {
      const before = known.get(cell)
      if (before) return before
      const read = fromText(cell, def, options, columnLookup)
      known.set(cell, read)
      return read
    }
  })
  return lines.map((cells, i) => {
    const problems: ParsedRow['problems'] = []
    const set: ParsedRow['set'] = {}
    const full = cells[titleIndex] ?? ''
    const title = cut(full, MAX_TITLE)
    if (title !== full) problems.push({ column: header[titleIndex] ?? 'Title', message: 'The title was shortened.' })
    for (const [n, { index, header: name, prop }] of columns.entries()) {
      const raw = cells[index] ?? ''
      // Spaces that a file keeps in quotes mean something in text only.
      const cell = prop.def.type === 'text' ? raw : raw.trim()
      if (cell === '') continue
      const read = readers[n]!(cell)
      const value = read.value as PropertyValue
      if (value !== null && !(Array.isArray(value) && value.length === 0)) set[prop.id] = value
      if (read.lost) problems.push({ column: name, message: `Could not read "${cut(cell, 100)}" as ${prop.def.type}.` })
    }
    return { line: i + 2, title, set, problems }
  })
}

async function lookupFor(
  tx: Tx,
  columns: Column[],
): Promise<{ lookup: Lookup; byTitle: Map<string, Map<string, string>> }> {
  const lookup: Lookup = { users: new Map(), files: new Map(), titles: new Map(), pagesByTitle: new Map() }
  if (columns.some((c) => c.prop.def.type === 'person')) {
    const users = await tx.db
      .selectFrom('users')
      .select(['id', 'name', 'email'])
      .where('disabled_at', 'is', null)
      .execute()
    for (const user of users) lookup.users.set(user.id, { name: user.name, email: user.email })
  }
  // Pages of each related database by title, as far as the actor may see them.
  const byTitle = new Map<string, Map<string, string>>()
  for (const column of columns) {
    if (column.prop.def.type !== 'relation' || byTitle.has(column.prop.def.config.databaseId)) continue
    const target = column.prop.def.config.databaseId
    const map = new Map<string, string>()
    const { rows } = await sql<{ id: string; title: string }>`select id, title from pages
      where database_id = ${target}::uuid and deleted_at is null and not is_template
        and ${visible(tx.actor, 'view', 'pages.access_root')} order by id`.execute(tx.db)
    for (const row of rows) {
      const key = row.title.trim().toLowerCase()
      if (key && !map.has(key)) map.set(key, row.id)
    }
    byTitle.set(target, map)
  }
  return { lookup, byTitle }
}
