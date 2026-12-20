import { connect } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('event streams of clients that vanish', () => {
  let app: TestApp
  let ada: TestUser
  beforeAll(async () => {
    app = await createTestApp({ listen: true, config: { DATABASE_POOL_SIZE: '8' } })
    ada = await app.user('Ada')
  })
  afterAll(() => app.close())

  /** Opens a stream and returns what arrived until the given text was there. */
  async function open(until: string): Promise<{ text: () => string; ended: () => boolean; close: () => void }> {
    const controller = new AbortController()
    const response = await fetch(`${app.url}/api/v1/events`, {
      headers: { cookie: ada.cookie },
      signal: controller.signal,
    })
    let text = `${response.status} `
    let ended = false
    void (async () => {
      try {
        for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) text += chunk
      } catch {
        // Aborted by the test.
      }
      ended = true
    })()
    for (let i = 0; i < 200 && !text.includes(until) && !ended; i++) await pause(10)
    return { text: () => text, ended: () => ended, close: () => controller.abort() }
  }

  it('gives the place back when the client goes away before the stream has begun', async () => {
    const { port } = new URL(app.url)
    // While every connection of the database is taken, the sign-in check of the requests waits.
    const taken = await Promise.all(Array.from({ length: 8 }, () => app.ctx.pool.connect()))
    const sockets = await Promise.all(
      Array.from(
        { length: 25 },
        () =>
          new Promise<ReturnType<typeof connect>>((resolve) => {
            const socket = connect(Number(port), '127.0.0.1', () => {
              socket.write(`GET /api/v1/events HTTP/1.1\r\nHost: x\r\nCookie: ${ada.cookie}\r\n\r\n`, () =>
                resolve(socket),
              )
            })
            socket.on('error', () => {})
          }),
      ),
    )
    await pause(200)
    for (const socket of sockets) socket.destroy()
    await pause(200)
    for (const client of taken) client.release()
    await pause(300)
    const stream = await open('connected')
    expect(stream.text()).toContain('200 retry: 5000')
    stream.close()
  })

  it('ends the streams when events could not be delivered, so that clients load everything again', async () => {
    const stream = await open('connected')
    const { db } = app.ctx
    // The events are stored, but reading who may see them fails once.
    const select = db.selectFrom
    ;(db as { selectFrom: unknown }).selectFrom = () => {
      throw new Error('Connection terminated unexpectedly')
    }
    app.ctx.bus.publish({
      type: 'page.updated',
      data: { pageId: ada.id, spaceId: ada.id, parentId: null, fields: ['title'] },
      actor: ada.actor,
      at: new Date(),
      seq: null,
    })
    await pause(200)
    ;(db as { selectFrom: unknown }).selectFrom = select
    expect(stream.ended()).toBe(true)
    const next = await open('connected')
    expect(next.text()).toContain('200 retry: 5000')
    next.close()
  })
})
