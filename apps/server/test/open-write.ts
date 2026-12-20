import pg from 'pg'
import type { TestApp } from './harness.ts'

/**
 * Keeps a writing transaction open next to the application, as a large save does. Events of later transactions are not
 * handed out before it ends. With `database`, it runs in that other database of the same server.
 */
export async function openWrite(app: TestApp, database?: string): Promise<() => Promise<void>> {
  const url = new URL(app.config.DATABASE_URL)
  if (database) url.pathname = `/${database}`
  const client = new pg.Client({ connectionString: url.href })
  await client.connect()
  await client.query('begin')
  await client.query('select pg_current_xact_id()')
  return async () => {
    await client.query('commit')
    await client.end()
  }
}
