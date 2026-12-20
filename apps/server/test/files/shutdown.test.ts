import { connect } from 'node:net'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { MemoryStorage } from '../../src/files/storage.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { createPage, FakeDocs, png, upload } from './support.ts'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('stopping while somebody downloads', () => {
  let app: TestApp
  let ann: TestUser
  const docs = new FakeDocs()
  beforeAll(async () => {
    app = await createTestApp({ listen: true, services: { docs: docs.service() } })
    ann = await app.user('Ann')
  })
  afterAll(() => app.close())

  it('saves and ends without waiting for a download on a slow line', async () => {
    const spaceId = await app.space({ [ann.id]: 'full' })
    const pageId = await createPage(app, spaceId, { title: 'Video' })
    const { body: info } = await upload(app, ann, pageId, { name: 'film.png', body: png(10, 10) })
    // More than fits into the buffers between server and client, which stops reading at once.
    ;(app.ctx.storage as MemoryStorage).get = async () =>
      Readable.from(Array.from({ length: 2000 }, () => Buffer.alloc(64 * 1024)))
    await app.ctx.db
      .updateTable('files')
      .set({ size_bytes: 2000 * 64 * 1024 })
      .where('id', '=', info.id)
      .execute()
    const { port } = new URL(app.url)
    const socket = connect(Number(port), '127.0.0.1')
    socket.on('error', () => {})
    socket.write(`GET /api/v1/files/${info.id} HTTP/1.1\r\nHost: x\r\nCookie: ${ann.cookie}\r\n\r\n`)
    await new Promise<void>((resolve) => socket.once('data', () => resolve()))
    socket.pause()
    await pause(300)

    const stopped = app.stop().then(() => 'stopped')
    const result = await Promise.race([stopped, pause(12_000).then(() => 'still waiting')])
    socket.destroy()
    await stopped
    expect(result).toBe('stopped')
  })
})
