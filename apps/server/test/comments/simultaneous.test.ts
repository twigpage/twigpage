import type { CommentThread } from '@twigpage/schema/api'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPage, FakeDocs } from '../files/support.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Two people in one thread at the same moment. The order is forced with a lock from outside the application. */
describe('simultaneous comments', () => {
  let app: TestApp
  let ann: TestUser
  let ben: TestUser
  let spaceId: string
  let pageId: string
  beforeAll(async () => {
    app = await createTestApp({
      services: { docs: new FakeDocs().service() },
      config: { SMTP_URL: 'smtp://127.0.0.1:9', MAIL_FROM: 'Twigpage <twigpage@example.com>' },
    })
    ann = await app.user('Ann')
    ben = await app.user('Ben')
    spaceId = await app.space([{ subject: { kind: 'everyone' }, role: 'full' }])
    pageId = await createPage(app, spaceId, { title: 'Plans' })
  })
  afterAll(() => app.close())

  const start = (body = 'Question') => ann.ok<CommentThread>('POST', `/pages/${pageId}/threads`, { body })

  /** Runs the requests one after the other up to the thread's lock, then lets them go. */
  async function queued<T>(threadId: string, requests: (() => Promise<T>)[]): Promise<T[]> {
    const client = new pg.Client({ connectionString: app.config.DATABASE_URL })
    await client.connect()
    await client.query('begin')
    await client.query('select 1 from comment_threads where id = $1 for update', [threadId])
    const running: Promise<T>[] = []
    for (const request of requests) {
      running.push(request())
      await pause(150)
    }
    await client.query('commit')
    await client.end()
    return Promise.all(running)
  }

  it('says that the thread is gone when a reply arrives while it is deleted', async () => {
    const thread = await start()
    const [deleted, reply] = await queued(thread.id, [
      () => ann.request('DELETE', `/comments/${thread.comments[0]!.id}`),
      () => ben.request('POST', `/threads/${thread.id}/comments`, { body: 'Answer' }),
    ])
    expect(deleted!.status).toBe(200)
    expect(reply!.status).toBe(404)
  })

  it('resolves a thread once', async () => {
    const thread = await start()
    const [first, second] = await queued(thread.id, [
      () => ann.request<CommentThread>('POST', `/threads/${thread.id}/resolve`),
      () => ben.request<CommentThread>('POST', `/threads/${thread.id}/resolve`),
    ])
    expect([first!.status, second!.status]).toEqual([200, 200])
    expect(second!.body.resolvedBy?.id).toBe(ann.id)
    const events = await app.ctx.db.selectFrom('events').select('data').where('type', '=', 'comment.resolved').execute()
    expect(events.filter((e) => (e.data as { threadId: string }).threadId === thread.id)).toHaveLength(1)
  })

  it('does not bring back the text of a comment that is deleted while it is edited', async () => {
    const thread = await start()
    await ben.ok('POST', `/threads/${thread.id}/comments`, { body: 'Answer' })
    const first = thread.comments[0]!.id
    const [deleted, edited] = await queued(thread.id, [
      () => ann.request('DELETE', `/comments/${first}`),
      () => ann.request('PATCH', `/comments/${first}`, { body: 'Edited' }),
    ])
    expect(deleted!.status).toBe(200)
    expect([200, 404]).toContain(edited!.status)
    const row = await app.ctx.db.selectFrom('comments').select('body').where('id', '=', first).executeTakeFirstOrThrow()
    expect(row.body).toBeNull()
  })

  it('saves comments of two people who each mention others of the same thread', async () => {
    const people = await Promise.all(Array.from({ length: 8 }, (_, i) => app.user(`P${i}`)))
    const mention = (user: TestUser) => `@[${user.name}](user:${user.id})`
    const { db } = app.ctx
    for (let round = 0; round < 25; round++) {
      const thread = await start(`Round ${round}`)
      for (const person of people)
        await db
          .insertInto('comments')
          .values({ id: crypto.randomUUID(), thread_id: thread.id, author_id: person.id, body: 'x' })
          .execute()
      // No email job waits from the round before, as when the delay has passed.
      await app.ctx.pool.query(`delete from jobs.job where name = 'mail.notifications'`)
      const replies = await Promise.all(
        people.map((person, i) =>
          person.request('POST', `/threads/${thread.id}/comments`, {
            body: `${mention(people[(i + 1) % 8]!)} and ${mention(people[(i + 5) % 8]!)}`,
          }),
        ),
      )
      expect(replies.map((reply) => reply.status)).toEqual(Array(8).fill(201))
    }
  })

  it('answers with a clear error to text that the database cannot store', async () => {
    const reply = await ann.request('POST', `/pages/${pageId}/threads`, { body: 'zero \u0000 byte' })
    expect(reply.status).toBe(400)
    expect((await ann.request('GET', '/search?q=%00')).status).toBe(400)
  })
})
