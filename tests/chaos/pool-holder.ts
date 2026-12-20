import { createPool } from '../../apps/server/src/db/index.ts'

/**
 * Holds a database connection checked out and idle, as every transaction does between two statements, and reports
 * whether the process survives the connection being cut meanwhile. Used by `database.test.ts`.
 */
const pool = createPool(process.env['CHAOS_DATABASE_URL']!, 2)
const client = await pool.connect()
await client.query('begin')
await client.query('select 1')
process.send?.('holding')
await new Promise((resolve) => setTimeout(resolve, 1500))
const failed = await client.query('select 1').then(
  () => false,
  () => true,
)
client.release(failed ? new Error('connection lost') : undefined)
// The pool replaces the lost connection.
await pool.query('select 1')
process.send?.(`alive ${failed ? 'after a failed statement' : ''}`)
await pool.end()
