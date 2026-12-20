import {
  type BulkResult,
  DATE_RANGES,
  type Database,
  FILTER_OPERATORS,
  type Page,
  type Property,
  type QueryResult,
  type RowResult,
} from '@twigpage/schema/api'
import { z } from 'zod'
import { operatorsOf } from '../../databases/filter.ts'
import { type Session, ToolError } from '../api.ts'
import { pageId, type Tool, tool } from '../define.ts'
import { describeProperty, pageLine, type Refs, readable } from '../format.ts'
import { type NamedChange, type NamedGroup, toChange, toFilter, toSorts, visibleDatabase } from '../names.ts'

const databaseId = pageId('Id of the database (it is a page of kind database).')

/** A date says what it takes: the API refuses a time or an end where the property has none. */
function describe(property: Property): string {
  const line = describeProperty(property)
  if (property.type !== 'date') return line
  const { withTime, withEnd } = property.config
  return `${line}; ${withTime ? 'day, or day with time like 2030-01-31T09:00:00+01:00' : 'day only, no time'}${withEnd ? '; a range is the list [start, end]' : ''}`
}

/** Properties with the same operators share a line. */
function operatorLines(database: Database): string[] {
  const fields = new Map([[operatorsOf(null).join(', '), ['title']]])
  for (const property of database.properties) {
    const operators = operatorsOf(property).join(', ')
    fields.set(operators, [...(fields.get(operators) ?? []), property.name])
  }
  return [...fields].map(([operators, names]) => `- ${names.join(', ')}: ${operators}`)
}

export const getDatabase = tool({
  name: 'get_database',
  title: 'Show a database schema',
  description:
    'Shows the properties of a database with their types, option names and filter operators, and its saved views. Use the names with query_database, create_page and update_properties.',
  readOnly: true,
  input: z.strictObject({ databaseId }),
  async run(session, input) {
    const database = await session.call<Database>('GET', `/databases/${input.databaseId}`)
    return [
      `Database ${pageLine(database)}`,
      'Properties (besides the title of each row, field "title"):',
      ...database.properties.map(describe),
      'Filter operators for query_database:',
      ...operatorLines(database),
      database.views.length
        ? `Views: ${database.views.map((v) => `${v.name} (${v.type}, ${v.id})`).join(', ')}`
        : 'No saved views.',
      'Rows are pages: read one with get_page, create one with create_page and this database as parentId.',
    ].join('\n')
  },
})

const Value = z.union([z.string(), z.number(), z.boolean(), z.array(z.string()).max(500), z.null()])
/** Told once for `where`; conditions stand in its schema twice, also inside groups. */
const CONDITIONS = `Conditions: field is a property name or "title". Operators by type (get_database lists them per property): text equals, contains, starts_with, ends_with; number equals, greater, greater_or_equal, less, less_or_equal; select, status equals, any_of; status in_group; multi-select, person, relation contains, any_of, all_of; date on, before, after, on_or_before, on_or_after, within; checkbox equals. Opposites: not_equals, not_contains, none_of, not_in_group. is_empty, is_not_empty take no value. Values: option names; people as name, id or "me"; relations as id or title; dates "2030-01-31", "today", "-7d"; for within ${DATE_RANGES.join(', ')}; for in_group todo, in_progress, done; lists for any_of, none_of, all_of.`

const Condition = z.strictObject({
  field: z.string().min(1),
  operator: z.enum(FILTER_OPERATORS),
  value: Value.optional(),
})
const Group = z.strictObject({ match: z.enum(['all', 'any']).default('all'), where: z.array(Condition).min(1).max(50) })
/** Without it the answer to a wrong operator would only be "invalid input". */
const NO_CONDITION = `expected a condition { field, operator, value } or a group { match, where }. Operators: ${FILTER_OPERATORS.join(', ')}.`

const rowLine = (database: Database, row: QueryResult['rows'][number], refs: Refs) => {
  const values = database.properties
    .map((p) => [p.name, readable(p, row.properties[p.id], refs)] as const)
    .filter(([, value]) => value !== '—')
    .map(([name, value]) => `${name}: ${value}`)
  return `- ${pageLine(row)}${values.length ? ` | ${values.join(' | ')}` : ''}`
}

const refsOf = (result: Pick<QueryResult, 'pages' | 'users' | 'files'>): Refs => ({
  pages: result.pages,
  users: result.users,
  files: result.files,
})

export const queryDatabase = tool({
  name: 'query_database',
  title: 'Query database rows',
  description:
    'Lists rows of a database with readable values. Filter with conditions on properties by name ("where", combined with "match": all or any; items may be groups for mixed logic), sort by property names, or search the titles. Returns a cursor when more rows exist.',
  readOnly: true,
  input: z.strictObject({
    databaseId,
    where: z
      .array(z.union([Condition, Group], { error: NO_CONDITION }))
      .max(50)
      .optional()
      .describe(CONDITIONS),
    match: z.enum(['all', 'any']).default('all').describe('How the conditions in "where" combine.'),
    sorts: z
      .array(z.strictObject({ field: z.string().min(1), direction: z.enum(['asc', 'desc']).default('asc') }))
      .max(10)
      .optional(),
    search: z.string().max(500).optional().describe('Words in the row titles.'),
    viewId: pageId('Only the rows of this saved view, in its order. "where" narrows them further.').optional(),
    limit: z.number().int().min(1).max(100).default(25),
    cursor: z.string().max(500).optional(),
  }),
  async run(session, input) {
    const database = await session.call<Database>('GET', `/databases/${input.databaseId}`)
    const group: NamedGroup | null = input.where?.length ? { match: input.match, where: input.where } : null
    const result = await session.call<QueryResult>('POST', `/databases/${input.databaseId}/query`, {
      body: {
        ...(input.viewId ? { viewId: input.viewId } : {}),
        // As `filter` it would take the place of the filter of the view.
        ...(group ? { [input.viewId ? 'extraFilter' : 'filter']: await toFilter(session, database, group) } : {}),
        ...(input.sorts ? { sorts: toSorts(database, input.sorts) } : {}),
        ...(input.search ? { search: input.search } : {}),
        limit: input.limit,
        cursor: input.cursor ?? null,
      },
    })
    if (result.rows.length === 0)
      return `No rows match (database has ${result.total === 0 ? 'no matching' : result.total} rows).`
    const refs = refsOf(result)
    const more = result.nextCursor ? `\nMore rows: call again with cursor "${result.nextCursor}".` : ''
    return `${result.total} row${result.total === 1 ? '' : 's'} match, showing ${result.rows.length}:\n${result.rows.map((row) => rowLine(database, row, refs)).join('\n')}${more}`
  },
})

const Values = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]))
const Lists = z.record(z.string(), z.array(z.string()).min(1).max(1000))
const Change = { set: Values.optional(), add: Lists.optional(), remove: Lists.optional() }

const MAX_ROWS = 100
const isEmpty = (change: NamedChange) => !change.set && !change.add && !change.remove
const NO_ROW =
  'This page is not a row of a database, so it has no properties. Title and icon are changed with update_page.'

type RowChange = NamedChange & { pageId: string }

async function databaseOfRow(session: Session, databaseId: string): Promise<Database> {
  const database = await visibleDatabase(session, databaseId)
  if (database) return database
  throw new ToolError(
    'forbidden',
    'You can see this row, but not the database it belongs to, so its properties cannot be changed here.',
  )
}

/** All or nothing. What can be checked before is checked for every row, so that one answer names all mistakes. */
async function updateRows(session: Session, rows: readonly RowChange[]): Promise<string> {
  const twice = rows.find((row, i) => rows.findIndex((other) => other.pageId === row.pageId) !== i)
  if (twice) throw new ToolError('invalid_input', `Row ${twice.pageId} is given twice. Nothing was changed.`)
  const { databaseId: id } = await session.call<Page>('GET', `/pages/${rows[0]!.pageId}`)
  if (!id) throw new ToolError('invalid_input', `${rows[0]!.pageId}: ${NO_ROW} Nothing was changed.`)
  const database = await databaseOfRow(session, id)
  const problems: string[] = []
  const changes: { pageId: string; change: Awaited<ReturnType<typeof toChange>> }[] = []
  for (const row of rows) {
    try {
      if (isEmpty(row)) throw new ToolError('invalid_input', 'Give set, add or remove.')
      changes.push({ pageId: row.pageId, change: await toChange(session, database, row) })
    } catch (error) {
      if (!(error instanceof ToolError)) throw error
      problems.push(`- ${row.pageId}: ${error.message}`)
    }
  }
  if (problems.length)
    throw new ToolError(
      'invalid_input',
      `Nothing was changed, because ${problems.length} of ${rows.length} rows have mistakes:\n${problems.join('\n')}`,
    )
  try {
    const { changed } = await session.call<BulkResult>('POST', `/databases/${id}/rows/bulk`, {
      body: { rows: changes },
    })
    const same = rows.length - changed
    return `Updated ${changed} of ${rows.length} rows in ${pageLine(database)}.${same ? ` ${same} had these values already.` : ''}`
  } catch (error) {
    if (!(error instanceof ToolError)) throw error
    const row = (error.details as { pageId?: string } | undefined)?.pageId
    throw new ToolError(error.code, `Nothing was changed. ${row ? `${row}: ` : ''}${error.message}`, error.details)
  }
}

export const updateProperties = tool({
  name: 'update_properties',
  title: 'Change property values of rows',
  description:
    'Changes properties of a database row by property name. "set" replaces values (option names for select and status, null clears). "add" and "remove" change lists (multi-select, people, relations, files) without overwriting what others added meanwhile. For several rows of one database give "rows" instead of pageId: all are changed or none. The title is changed with update_page.',
  readOnly: false,
  idempotent: true,
  destructive: true,
  input: z.strictObject({
    pageId: pageId('The row.').optional(),
    ...Change,
    rows: z
      .array(z.strictObject({ pageId: pageId('The row.'), ...Change }))
      .min(1)
      .max(MAX_ROWS)
      .optional()
      .describe(`Up to ${MAX_ROWS} rows, each with its own set, add and remove.`),
  }),
  async run(session, input) {
    const { pageId: id, rows, ...own } = input
    if (rows) {
      if (id || !isEmpty(own))
        throw new ToolError(
          'invalid_input',
          'Give either pageId with set, add, remove, or rows with these in each row.',
        )
      return updateRows(session, rows)
    }
    if (!id) throw new ToolError('invalid_input', 'Give the pageId of a row, or rows.')
    if (isEmpty(own)) throw new ToolError('invalid_input', 'Nothing to change: give set, add or remove.')
    const page = await session.call<Page>('GET', `/pages/${id}`)
    if (!page.databaseId) return NO_ROW
    const database = await databaseOfRow(session, page.databaseId)
    const change = await toChange(session, database, own)
    const result = await session.call<RowResult>('PATCH', `/pages/${id}/properties`, { body: change })
    return `Updated. Now:\n${rowLine(database, result.row, refsOf(result))}`
  },
})

export const DATABASE_TOOLS: Tool[] = [getDatabase, queryDatabase, updateProperties]
