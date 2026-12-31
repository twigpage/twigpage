import { readdir, readFile } from 'node:fs/promises'
import { Kysely, type LogEvent, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { adoptRestoredEvents } from '../core/outbox.ts'
import type { DB } from './types.ts'

export type { DB, PageRow, PropertyRow, UserRow } from './types.ts'
/** A connection or a transaction. */
export type Db = Kysely<DB>

const INT8 = 20
const DATE = 1082
const parsers = new pg.TypeOverrides()
parsers.setTypeParser(INT8, (value) => {
  const number = Number(value)
  if (!Number.isSafeInteger(number)) throw new Error(`bigint out of range: ${value}`)
  return number
})
parsers.setTypeParser(DATE, (value) => value)

export function createPool(connectionString: string, max = 20): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    types: parsers,
    // Checks of rights look expensive to the planner, so PostgreSQL would compile them to machine code for every request.
    // That takes five to ten times as long as running them. A statement works with every connection pooler.
    onConnect: (client) => client.query('set jit = off'),
  })
  // Without a listener an error on an idle connection would end the process. The pool replaces the connection itself.
  pool.on('error', () => {})
  // The pool listens only while a connection is idle. A connection that breaks while checked out but between two
  // statements (inside every transaction) would end the process as well; its next statement fails instead.
  pool.on('connect', (client) => client.on('error', () => {}))
  return pool
}

/** `log` is told about every statement and its duration. Without it, Kysely does not measure. */
export const createDb = (pool: pg.Pool, log?: (event: LogEvent) => void): Db =>
  new Kysely<DB>({ dialect: new PostgresDialect({ pool }), ...(log ? { log } : {}) })

const MIGRATIONS = new URL('./migrations/', import.meta.url)
const LOCK = 7_318_240_001

export interface MigrateOptions {
  /** Folder of the migration files. Tests use a copy with files of their own. */
  folder?: URL
  /** The last file to apply; later ones stay pending. Tests of upgrades start from an older state this way. */
  to?: string
}

const migrationFiles = async (folder: URL) => (await readdir(folder)).filter((name) => name.endsWith('.sql')).sort()

/** Applies new migration files in order, each in its own transaction. Safe when several processes start together. */
export async function migrate(
  pool: pg.Pool,
  log: (message: string) => void = () => {},
  { folder = MIGRATIONS, to }: MigrateOptions = {},
): Promise<void> {
  const all = await migrationFiles(folder)
  if (to !== undefined && !all.includes(to)) throw new Error(`No migration ${to}`)
  const files = to === undefined ? all : all.filter((name) => name <= to)
  const client = await pool.connect()
  try {
    await client.query('select pg_advisory_lock($1)', [LOCK])
    await client.query(
      'create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())',
    )
    const done = new Set(
      (await client.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name),
    )
    for (const name of files) {
      if (done.has(name)) continue
      const text = await readFile(new URL(name, folder), 'utf8')
      await client.query('begin')
      try {
        await client.query(text)
        await client.query('insert into schema_migrations (name) values ($1)', [name])
        await client.query('commit')
      } catch (error) {
        await client.query('rollback')
        throw new Error(`Migration ${name} failed: ${(error as Error).message}`, { cause: error })
      }
      log(`Applied migration ${name}`)
    }
    if (await adoptRestoredEvents(client))
      log('The database comes from another PostgreSQL server: open events were lined up again')
  } finally {
    await client.query('select pg_advisory_unlock($1)', [LOCK]).catch(() => {})
    client.release()
  }
}

/** Migration files that the database has not applied yet. For the readiness check. */
export async function pendingMigrations(db: Db, folder = MIGRATIONS): Promise<string[]> {
  const files = await migrationFiles(folder)
  const { rows } = await sql<{ name: string }>`select name from schema_migrations`.execute(db)
  const done = new Set(rows.map((row) => row.name))
  return files.filter((name) => !done.has(name))
}
