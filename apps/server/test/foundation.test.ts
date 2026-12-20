import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { systemActor } from '../src/core/actor.ts'
import { newId } from '../src/core/ids.ts'
import { consumeEvents } from '../src/core/outbox.ts'
import { SecretBox } from '../src/core/secrets.ts'
import { createPool, migrate } from '../src/db/index.ts'
import { createTestApp, type TestApp } from './harness.ts'
import { openWrite } from './open-write.ts'

const WAIT = { timeout: 20_000, interval: 100 }

describe('foundation', { timeout: 30_000 }, () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp()
  })
  afterAll(() => app.close())

  it('stores events with the transaction and tells listeners only after the commit', async () => {
    const { ctx } = app
    const seen: string[] = []
    ctx.bus.on('space.changed', (event) => void seen.push(event.data.spaceId))
    await consumeEvents(ctx.db, 'test', async () => {})
    const [kept, dropped] = [newId(), newId()]
    await ctx.transaction(systemActor(), async (tx) => {
      await tx.emit('space.changed', { spaceId: kept })
      expect(seen).toEqual([])
    })
    await expect(
      ctx.transaction(systemActor(), async (tx) => {
        await tx.emit('space.changed', { spaceId: dropped })
        throw new Error('stop')
      }),
    ).rejects.toThrow('stop')
    await ctx.bus.idle()
    expect(seen).toEqual([kept])
    const stored: unknown[] = []
    await vi.waitFor(async () => {
      await consumeEvents(ctx.db, 'test', async (events) => void stored.push(...events.map((e) => e.data)))
      expect(stored).toEqual([{ spaceId: kept }])
    }, WAIT)
  })

  it('reports a finished change as finished, whatever happens after the commit', async () => {
    const { ctx } = app
    const logged = vi.spyOn(ctx.log, 'error').mockImplementation(() => {})
    const steps: string[] = []
    const seen: string[] = []
    const off = ctx.bus.on('space.changed', (event) => void seen.push(event.data.spaceId))
    const spaceId = newId()
    let attempts = 0
    try {
      const result = await ctx.transaction(systemActor(), async (tx) => {
        attempts += 1
        tx.afterCommit(() => {
          steps.push('first')
          throw new Error('no connection')
        })
        tx.afterCommit(() => void steps.push('second'))
        await tx.emit('space.changed', { spaceId })
        // Only the attempt that was committed counts.
        if (attempts < 3) throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
        return 'fine'
      })
      expect(result).toBe('fine')
      await ctx.bus.idle()
      expect(attempts).toBe(3)
      expect(steps).toEqual(['first', 'second'])
      expect(seen).toEqual([spaceId])
      expect(logged).toHaveBeenCalledOnce()
    } finally {
      off()
      logged.mockRestore()
    }
  })

  it('does not skip an event whose transaction commits late', async () => {
    const { ctx } = app
    const stored: unknown[] = []
    const consume = () =>
      consumeEvents(ctx.db, 'late', async (events) => void stored.push(...events.map((e) => e.data.spaceId)))
    await consume()
    const [slow, fast] = [newId(), newId()]
    await ctx.transaction(systemActor(), async (tx) => {
      await tx.emit('space.changed', { spaceId: slow })
      await ctx.transaction(systemActor(), (other) => other.emit('space.changed', { spaceId: fast }))
      await consume()
      expect(stored).toEqual([])
    })
    await vi.waitFor(async () => {
      await consume()
      expect(stored).toEqual([slow, fast])
    }, WAIT)
  })

  it('waits for a late transaction of its own, but not for one in another database', async () => {
    const { ctx } = app
    const stored: unknown[] = []
    const consume = () =>
      consumeEvents(ctx.db, 'neighbour', async (events) => void stored.push(...events.map((e) => e.data.spaceId)))
    const endOther = await openWrite(app, 'postgres')
    try {
      await consume()
      const [slow, fast] = [newId(), newId()]
      await ctx.transaction(systemActor(), async (tx) => {
        await tx.emit('space.changed', { spaceId: slow })
        await ctx.transaction(systemActor(), (other) => other.emit('space.changed', { spaceId: fast }))
        await consume()
        expect(stored).toEqual([])
      })
      await vi.waitFor(async () => {
        await consume()
        expect(stored).toEqual([slow, fast])
      }, WAIT)
    } finally {
      await endOther()
    }
  })

  it('does not skip an event that the consumer itself stores while others store newer ones', async () => {
    const { ctx } = app
    const stored: unknown[] = []
    await consumeEvents(ctx.db, 'writer', async () => {})
    const [first, second, own] = [newId(), newId(), newId()]
    await ctx.transaction(systemActor(), (tx) => tx.emit('space.changed', { spaceId: first }))
    const consume = () =>
      consumeEvents(ctx.db, 'writer', async (events, trx) => {
        stored.push(...events.map((e) => e.data.spaceId))
        if (!events.some((e) => e.data.spaceId === first)) return
        // The transaction of the consumer is older than this one, but commits after it.
        await ctx.transaction(systemActor(), (tx) => tx.emit('space.changed', { spaceId: second }))
        await sql`insert into events (type, data) values ('space.changed', ${JSON.stringify({ spaceId: own })}::jsonb)`.execute(
          trx,
        )
      })
    await vi.waitFor(async () => {
      await consume()
      expect(stored).toContain(second)
    }, WAIT)
    expect([...stored].sort()).toEqual([first, second, own].sort())
  })

  it('does not skip a late event when an older transaction has stored a newer one', async () => {
    const { ctx } = app
    const stored: unknown[] = []
    const consume = () =>
      consumeEvents(ctx.db, 'late-2', async (events) => void stored.push(...events.map((e) => e.data.spaceId)))
    await consume()
    const [first, second] = [newId(), newId()]
    const open = Promise.withResolvers<void>()
    const emitted = Promise.withResolvers<void>()
    let newerDone: Promise<unknown> = Promise.resolve()
    // The older transaction has the lower transaction id, but takes the higher event number and commits first.
    await ctx.transaction(systemActor(), async (tx) => {
      await sql`select pg_current_xact_id()`.execute(tx.db)
      newerDone = ctx.transaction(systemActor(), async (newer) => {
        await newer.emit('space.changed', { spaceId: first })
        emitted.resolve()
        await open.promise
      })
      await emitted.promise
      await tx.emit('space.changed', { spaceId: second })
    })
    await consume()
    open.resolve()
    await newerDone
    await vi.waitFor(async () => {
      await consume()
      expect(stored.sort()).toEqual([first, second].sort())
    }, WAIT)
  })

  it('goes on with events after the database was restored into another PostgreSQL server', async () => {
    const other = await createTestApp()
    const { ctx } = other
    const stored: unknown[] = []
    const consume = (consumer: string) =>
      consumeEvents(ctx.db, consumer, async (events) => void stored.push(...events.map((e) => e.data.spaceId)))
    const emit = async () => {
      const spaceId = newId()
      await ctx.transaction(systemActor(), (tx) => tx.emit('space.changed', { spaceId }))
      return spaceId
    }
    await consume('a')
    const handled = await emit()
    await vi.waitFor(async () => {
      await consume('a')
      expect(stored).toEqual([handled])
    }, WAIT)
    const open = await emit()
    // The ids a busier server would have left behind.
    await sql`update events set xid = (xid::text::numeric + 1e12)::text::xid8`.execute(ctx.db)
    await sql`update event_cursors set xid = (xid::text::numeric + 1e12)::text::xid8`.execute(ctx.db)
    const later = await emit()
    await consume('a')
    expect(stored).toEqual([handled])

    const pool = createPool(ctx.config.DATABASE_URL, 1)
    const messages: string[] = []
    await migrate(pool, (message) => messages.push(message))
    expect(messages).toEqual([expect.stringContaining('another PostgreSQL server')])
    await vi.waitFor(async () => {
      await consume('a')
      expect(stored).toEqual([handled, open, later])
    }, WAIT)
    // The next start finds nothing to do.
    await migrate(pool, (message) => messages.push(message))
    expect(messages).toHaveLength(1)
    await pool.end()
    await other.close()
  })

  it('runs jobs enqueued in a transaction only after its commit', async () => {
    const other = await createTestApp()
    const runs: number[] = []
    other.ctx.jobs.define<{ n: number }>('test', async (data) => void runs.push(data.n))
    await other.ctx.transaction(systemActor(), async (tx) => {
      await other.ctx.jobs.enqueue('test', { n: 1 }, { tx })
      await other.settle()
      expect(runs).toEqual([])
    })
    await other.ctx
      .transaction(systemActor(), async (tx) => {
        await other.ctx.jobs.enqueue('test', { n: 2 }, { tx })
        throw new Error('stop')
      })
      .catch(() => {})
    for (let i = 0; i < 3; i++) await other.ctx.jobs.enqueue('test', { n: 3 }, { key: 'same' })
    await other.settle()
    // The order of jobs is not guaranteed.
    expect(runs.sort()).toEqual([1, 3])
    await other.close()
  })

  it('encrypts secrets and binds them to their purpose', () => {
    const box = new SecretBox(Buffer.alloc(32, 7).toString('base64'))
    const sealed = box.seal('secret', 'a')
    expect(sealed.includes('secret')).toBe(false)
    expect(box.open(sealed, 'a')).toBe('secret')
    expect(() => box.open(sealed, 'b')).toThrow()
  })
})
