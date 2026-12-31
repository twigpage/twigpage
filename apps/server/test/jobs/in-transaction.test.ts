import type { Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { systemActor } from '../../src/core/actor.ts'
import type { DB } from '../../src/db/index.ts'
import { executeIn } from '../../src/jobs/index.ts'
import { createTestApp, type TestApp } from '../harness.ts'

/** Statements of the job queue that run inside the transaction of a change. */
describe('statements of the job queue in a transaction', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp()
  })
  afterAll(() => app.close())

  const inTransaction = <T>(run: (trx: Transaction<DB>) => Promise<T>): Promise<T> =>
    app.ctx.transaction(systemActor(), (tx) => run(tx.db as Transaction<DB>))

  it('passes the text on as it is: a parameter used twice, and what only looks like one', async () => {
    const { rows } = await inTransaction((trx) =>
      executeIn(
        trx,
        `select $2::int as second, $1::text as first, $1::text || '!' as again, '$3 and $1' as quoted,
          $body$costs $2$body$ as dollars, $3::jsonb -> 'n' as json`,
        ['a', 2, JSON.stringify({ n: 7 })],
      ),
    )
    expect(rows).toEqual([{ second: 2, first: 'a', again: 'a!', quoted: '$3 and $1', dollars: 'costs $2', json: 7 }])
  })

  it('runs on the connection of the transaction: it sees what the transaction wrote, and goes with it', async () => {
    await app.ctx.pool.query('create table job_probe (n int)')
    await inTransaction(async (trx) => {
      await executeIn(trx, 'insert into job_probe values ($1)', [1])
      // Another connection does not see the row yet; the statement in the transaction does.
      expect((await app.ctx.pool.query('select n from job_probe')).rows).toEqual([])
      expect((await executeIn(trx, 'select n from job_probe')).rows).toEqual([{ n: 1 }])
    })
    await inTransaction(async (trx) => {
      await executeIn(trx, 'insert into job_probe values ($1)', [2])
      throw new Error('stop')
    }).catch(() => {})
    expect((await app.ctx.pool.query('select n from job_probe')).rows).toEqual([{ n: 1 }])
  })
})
