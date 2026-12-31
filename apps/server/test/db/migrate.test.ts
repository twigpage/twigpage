import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, createPool, migrate, pendingMigrations } from '../../src/db/index.ts'
import { createDatabase, databaseUrl, dropDatabase } from '../harness.ts'

const MIGRATIONS = new URL('../../src/db/migrations/', import.meta.url)

describe('migrate', { timeout: 60_000 }, () => {
  let files: string[] = []
  const databases: string[] = []
  const pools: pg.Pool[] = []
  let folder = ''

  /** A pool on a new, empty database. Both are removed after the tests. */
  const emptyDatabase = async (connections = 1) => {
    const name = await createDatabase()
    databases.push(name)
    const pool = createPool(databaseUrl(name), connections)
    pools.push(pool)
    return pool
  }
  const applied = async (pool: pg.Pool) =>
    (await pool.query<{ name: string }>('select name from schema_migrations order by name')).rows.map((row) => row.name)

  beforeAll(async () => {
    files = (await readdir(MIGRATIONS)).filter((name) => name.endsWith('.sql')).sort()
    folder = await mkdtemp(join(tmpdir(), 'twigpage-migrations-'))
    await cp(MIGRATIONS, folder, { recursive: true })
  })
  afterAll(async () => {
    for (const pool of pools) await pool.end().catch(() => {})
    for (const name of databases) await dropDatabase(name)
    if (folder) await rm(folder, { recursive: true, force: true })
  })

  it('leaves nothing of a failed migration behind and finishes once the file is corrected', async () => {
    const pool = await emptyDatabase()
    const db = createDb(pool)
    const url = pathToFileURL(`${folder}/`)
    const broken = join(folder, '9999_probe.sql')
    await writeFile(broken, 'create table upgrade_probe (id int primary key);\ninsert into no_such_table values (1);\n')
    await expect(migrate(pool, undefined, { folder: url })).rejects.toThrow(
      'Migration 9999_probe.sql failed: relation "no_such_table" does not exist',
    )
    const { rows } = await pool.query<{ probe: string | null }>(`select to_regclass('upgrade_probe')::text as probe`)
    expect(rows).toEqual([{ probe: null }])
    expect(await applied(pool)).toEqual(files)
    expect(await pendingMigrations(db, url)).toEqual(['9999_probe.sql'])

    await writeFile(broken, 'create table upgrade_probe (id int primary key);\ninsert into upgrade_probe values (1);\n')
    const messages: string[] = []
    await migrate(pool, (message) => messages.push(message), { folder: url })
    expect(messages).toEqual(['Applied migration 9999_probe.sql'])
    expect((await pool.query('select id from upgrade_probe')).rows).toEqual([{ id: 1 }])
    expect(await applied(pool)).toEqual([...files, '9999_probe.sql'])
    expect(await pendingMigrations(db, url)).toEqual([])
    await rm(broken)
  })

  it('applies every file exactly once when several processes start together', async () => {
    const first = await emptyDatabase()
    // Four pools on the same database, like four instances of the application.
    const others = [1, 2, 3].map(() => {
      const pool = createPool(databaseUrl(databases.at(-1)!), 1)
      pools.push(pool)
      return pool
    })
    const messages: string[] = []
    await Promise.all([first, ...others].map((pool) => migrate(pool, (message) => messages.push(message))))
    expect(messages.sort()).toEqual(files.map((name) => `Applied migration ${name}`))
    expect(await applied(first)).toEqual(files)
  })

  it('migrates up to a given file and lists the rest as pending', async () => {
    const pool = await emptyDatabase()
    const db = createDb(pool)
    const middle = files[6]!
    await migrate(pool, undefined, { to: middle })
    expect(await applied(pool)).toEqual(files.slice(0, 7))
    expect(await pendingMigrations(db)).toEqual(files.slice(7))
    await expect(migrate(pool, undefined, { to: '0000_none.sql' })).rejects.toThrow('No migration 0000_none.sql')
    await migrate(pool)
    expect(await pendingMigrations(db)).toEqual([])
    expect(await applied(pool)).toEqual(files)
  })
})
