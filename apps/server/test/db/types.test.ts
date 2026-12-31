import { readFile } from 'node:fs/promises'
import { GrantSubject, NotificationKind, PROPERTY_TYPES, ROLES, VersionKind } from '@twigpage/schema/api'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, databaseUrl, dropDatabase } from '../harness.ts'
import { type CatalogColumn, columnsOf } from './catalog.ts'
import { type DeclaredColumn, type DeclaredTypes, flatten, readDeclaredTypes, type TypeNode } from './declared-types.ts'

/** Tables in `public` without a type in `DB`, and why. The job queue has a schema of its own and is not read here. */
const UNTYPED: Record<string, string> = {
  schema_migrations: '`migrate` alone writes and reads it, with plain SQL',
}

/** What the pool gives for each PostgreSQL type, see the type parsers in `db/index.ts`. */
const FAMILY: Record<string, string> = {
  text: 'string',
  varchar: 'string',
  uuid: 'string',
  citext: 'string',
  regconfig: 'string',
  tsvector: 'string',
  xid8: 'string',
  // No parser: the driver gives numeric as text, so that no digits are lost.
  numeric: 'string',
  // Parsed as text, see `db/index.ts`.
  date: 'string',
  int2: 'number',
  int4: 'number',
  // Parsed as a number, see `db/index.ts`.
  int8: 'number',
  float4: 'number',
  float8: 'number',
  bool: 'boolean',
  timestamptz: 'Date',
  timestamp: 'Date',
  json: 'json',
  jsonb: 'json',
  bytea: 'Buffer',
}

/** Imported string unions that types.ts uses for columns, with their values. */
const UNIONS: Record<string, readonly string[]> = {
  Role: ROLES,
  VersionKind: VersionKind.options,
  NotificationKind: NotificationKind.options,
  "GrantSubject['kind']": GrantSubject.options.map((option) => option.shape.kind.value),
  "PropertyDefinition['type']": PROPERTY_TYPES,
}

const PLAIN: Record<string, string> = {
  string: 'string',
  number: 'number',
  boolean: 'boolean',
  Date: 'Date',
  Buffer: 'Buffer',
}

interface Reading {
  families: Set<string>
  nullable: boolean
  /** The allowed values when the type is a union of string literals, else null. */
  literals: string[] | null
}

const isNull = (item: TypeNode) => item.kind === 'ref' && item.name === 'null' && item.args.length === 0

/** The family of one member of a union, and its values if it is a string literal or a known string union. */
function familyOf(item: TypeNode): { family: string; literals: readonly string[] | null } {
  if (item.kind === 'literal') return { family: 'string', literals: [item.value] }
  if (item.kind === 'array') return { family: `${familyOf(item.item).family}[]`, literals: null }
  if (item.kind === 'ref' && item.args.length === 0 && item.name in PLAIN)
    return { family: PLAIN[item.name]!, literals: null }
  const name = item.kind === 'index' ? `${item.base}['${item.key}']` : item.kind === 'ref' ? item.name : ''
  const values = UNIONS[name]
  if (!values) throw new Error(`Cannot tell what ${JSON.stringify(item)} is: add it to PLAIN or UNIONS`)
  return { family: 'string', literals: values }
}

/** What a select type says: its families, whether it has null, and the values of a string union. */
function readSelect(declared: DeclaredColumn, types: DeclaredTypes): Reading {
  const families = new Set<string>()
  let nullable = false
  const literals: string[] = []
  let onlyLiterals = true
  for (const item of flatten(declared.select, types.aliases)) {
    if (isNull(item)) nullable = true
    else if (declared.json) {
      families.add('json')
      onlyLiterals = false
    } else {
      const { family, literals: values } = familyOf(item)
      families.add(family)
      if (values) literals.push(...values)
      else onlyLiterals = false
    }
  }
  return { families, nullable, literals: onlyLiterals && literals.length > 0 ? literals.sort() : null }
}

const optional = (insert: TypeNode, types: DeclaredTypes) => {
  const items = flatten(insert, types.aliases)
  return items.some((item) => item.kind === 'ref' && (item.name === 'undefined' || item.name === 'never'))
}

const show = (column: CatalogColumn) => `${column.type}${column.isArray ? '[]' : ''}`

/** Every way in which the declared types and the database differ, one readable line each. */
function compare(types: DeclaredTypes, catalog: readonly CatalogColumn[]): string[] {
  const problems: string[] = []
  const tables = new Map<string, CatalogColumn[]>()
  for (const column of catalog) tables.set(column.table, [...(tables.get(column.table) ?? []), column])
  for (const table of tables.keys())
    if (!types.tables.has(table) && !(table in UNTYPED)) problems.push(`${table}: table without a type in DB`)
  for (const table of types.tables.keys())
    if (!tables.has(table)) problems.push(`${table}: typed in DB, but the database has no such table`)
  for (const [table, columns] of tables) {
    const declared = types.tables.get(table)
    if (!declared) continue
    for (const name of declared.keys())
      if (!columns.some((column) => column.column === name))
        problems.push(`${table}.${name}: typed, but the table has no such column`)
    for (const column of columns) {
      const where = `${table}.${column.column}`
      const type = declared.get(column.column)
      if (!type) {
        problems.push(`${where}: column without a type`)
        continue
      }
      const unknown = flatten(type.select, types.aliases).some((item) => item.kind === 'ref' && item.name === 'unknown')
      if (unknown) {
        if (!type.json && FAMILY[column.type] !== 'json') problems.push(`${where}: unknown is only for json columns`)
      } else {
        const reading = readSelect(type, types)
        if (reading.nullable !== !column.notNull)
          problems.push(
            `${where}: ${column.notNull ? 'not null in the database, but the type allows null' : 'nullable in the database, but the type has no null'}`,
          )
        const family = FAMILY[column.type]
        if (!family) throw new Error(`${where}: no family for the PostgreSQL type ${column.type}: add it to FAMILY`)
        const expected = column.isArray ? `${family}[]` : family
        const families = [...reading.families]
        if (families.length !== 1 || families[0] !== expected)
          problems.push(`${where}: ${show(column)} arrives as ${expected}, but the type says ${families.join(' | ')}`)
        if (column.allowed && JSON.stringify(reading.literals) !== JSON.stringify(column.allowed))
          problems.push(
            `${where}: the database allows ${column.allowed.join(', ')}, the type ${reading.literals?.join(', ') ?? 'any string'}`,
          )
      }
      const canLeaveOut = optional(type.insert, types)
      if (column.filled && !canLeaveOut)
        problems.push(`${where}: the database fills it when left out, but an insert must give it (use Generated)`)
      if (!column.filled && column.notNull && canLeaveOut)
        problems.push(`${where}: not null without a default, but an insert may leave it out`)
    }
  }
  return problems
}

describe('db/types.ts', () => {
  let database = ''
  let catalog: CatalogColumn[] = []
  beforeAll(async () => {
    database = await createDatabase({ template: true })
    const client = new pg.Client({ connectionString: databaseUrl(database) })
    await client.connect()
    try {
      catalog = await columnsOf(client)
    } finally {
      await client.end()
    }
  })
  afterAll(async () => {
    if (database) await dropDatabase(database)
  })

  it('matches the tables and columns of the migrated database', async () => {
    const types = readDeclaredTypes(await readFile(new URL('../../src/db/types.ts', import.meta.url), 'utf8'))
    const problems = compare(types, catalog)
    expect(problems, `db/types.ts and the database differ:\n${problems.join('\n')}`).toEqual([])
  })

  it('refuses a line of types.ts it cannot read', () => {
    expect(() => readDeclaredTypes('export interface DB {\n  users: UsersTable\n}\nconst x = 1\n')).toThrow(
      /line 4: a line this reader does not understand/,
    )
    expect(() => readDeclaredTypes('export interface T {\n  a?: string\n}\n')).toThrow(/line 2: not a member/)
  })
})
