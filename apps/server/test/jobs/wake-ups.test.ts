import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

/** Jobs that only say "there is something to do", when very many changes come at once. */
describe('wake-up jobs', () => {
  let app: TestApp
  let owner: TestUser
  let spaceId: string
  beforeAll(async () => {
    app = await createTestApp()
    owner = await app.user('Owner')
    spaceId = await app.space({ [owner.id]: 'full' }, 'Wiki')
  })
  afterAll(() => app.close())

  /** Statements with which pg-boss writes jobs while `work` runs. */
  async function writesDuring(work: () => Promise<void>): Promise<number> {
    const query = vi.spyOn(app.ctx.pool, 'query')
    try {
      await work()
      return query.mock.calls.filter(([text]) => typeof text === 'string' && /insert into\s+\S*job_common/i.test(text))
        .length
    } finally {
      query.mockRestore()
    }
  }

  it('writes a few jobs for thousands of changes in one transaction, not thousands', async () => {
    const { id } = await owner.ok<{ id: string }>('POST', '/pages', { spaceId, title: 'Changed often' })
    await app.settle()
    const writes = await writesDuring(async () => {
      await app.ctx.transaction(owner.actor, async (tx) => {
        for (let i = 0; i < 3000; i++)
          await tx.emit('page.updated', { pageId: id, spaceId, parentId: null, fields: ['title'] })
      })
      await app.ctx.bus.idle()
    })
    // At least one per consumer, at most one that was being written and one after it.
    expect(writes).toBeGreaterThanOrEqual(1)
    expect(writes).toBeLessThanOrEqual(6)
  })

  it('always writes a job after the last call', async () => {
    const order: string[] = []
    const original = app.ctx.pool.query.bind(app.ctx.pool)
    const query = vi.spyOn(app.ctx.pool, 'query').mockImplementation((async (text: string, values: unknown[]) => {
      if (!/insert into\s+\S*job_common/i.test(String(text))) return original(text, values)
      order.push('write begins')
      await sleep(30)
      return original(text, values)
    }) as never)
    try {
      const calls: Promise<void>[] = []
      for (let i = 0; i < 5; i++) {
        order.push(`call ${i}`)
        calls.push(app.ctx.jobs.enqueue('webhooks.dispatch', {}, { key: 'dispatch' }))
        await sleep(10)
      }
      await Promise.all(calls)
      expect(order.lastIndexOf('write begins')).toBeGreaterThan(order.indexOf('call 4'))
      expect(order.filter((entry) => entry === 'write begins').length).toBeLessThanOrEqual(3)
    } finally {
      query.mockRestore()
    }
  })

  it('tells every caller when the job could not be written, and writes the next one', async () => {
    const query = vi.spyOn(app.ctx.pool, 'query').mockRejectedValue(new Error('no database') as never)
    const calls = [1, 2, 3].map(() => app.ctx.jobs.enqueue('webhooks.dispatch', {}, { key: 'dispatch' }))
    const results = await Promise.allSettled(calls)
    query.mockRestore()
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected', 'rejected'])
    expect(await writesDuring(() => app.ctx.jobs.enqueue('webhooks.dispatch', {}, { key: 'dispatch' }))).toBe(1)
  })
})
