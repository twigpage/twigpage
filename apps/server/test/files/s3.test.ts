import { createHash } from 'node:crypto'
import { connect } from 'node:net'
import { ListMultipartUploadsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { createPage, download, FakeDocs, png, upload } from './support.ts'

/** Against the real S3 storage of the development services. */
describe('files in S3 storage', () => {
  let app: TestApp
  let editor: TestUser
  let pageId: string
  let s3: S3Client

  beforeAll(async () => {
    app = await createTestApp({
      storage: 's3',
      listen: true,
      services: { docs: new FakeDocs().service() },
      config: { MAX_UPLOAD_MB: '16' },
    })
    editor = await app.user('Editor')
    const spaceId = await app.space({ [editor.id]: 'full' })
    pageId = await createPage(app, spaceId)
    s3 = new S3Client({
      endpoint: app.config.S3_ENDPOINT,
      region: app.config.S3_REGION,
      forcePathStyle: true,
      credentials: { accessKeyId: app.config.S3_ACCESS_KEY, secretAccessKey: app.config.S3_SECRET_KEY },
    })
  })
  afterAll(async () => {
    s3?.destroy()
    await app.close()
  })

  async function objects(): Promise<string[]> {
    const list = await s3.send(new ListObjectsV2Command({ Bucket: app.config.S3_BUCKET }))
    return (list.Contents ?? []).map((o) => o.Key!).sort()
  }
  async function openMultipartUploads(): Promise<number> {
    const list = await s3.send(new ListMultipartUploadsCommand({ Bucket: app.config.S3_BUCKET }))
    return list.Uploads?.length ?? 0
  }
  async function rowKeys(): Promise<string[]> {
    const rows = await app.ctx.db.selectFrom('files').select('storage_key').execute()
    return rows.map((r) => r.storage_key).sort()
  }

  it('streams a large upload into storage and back, with ranges', async () => {
    // Several parts of a multipart upload, and larger than the general limit for request bodies.
    const body = Buffer.alloc(13 * 1024 * 1024)
    for (let i = 0; i < body.length; i += 4) body.writeUInt32LE(i, i)
    const reply = await upload(app, editor, pageId, { name: 'big.bin', body })
    expect(reply.status).toBe(201)
    expect(reply.body.sizeBytes).toBe(body.length)
    const row = await app.ctx.db
      .selectFrom('files')
      .selectAll()
      .where('id', '=', reply.body.id)
      .executeTakeFirstOrThrow()
    expect(row.sha256).toBe(createHash('sha256').update(body).digest('hex'))
    const got = await download(app, editor, `/files/${reply.body.id}`)
    expect(got.rawPayload.equals(body)).toBe(true)
    expect(got.headers['content-disposition']).toMatch(/^attachment/)
    const part = await download(app, editor, `/files/${reply.body.id}`, { range: 'bytes=6000000-6000099' })
    expect(part.statusCode).toBe(206)
    expect(part.rawPayload.equals(body.subarray(6_000_000, 6_000_100))).toBe(true)
    expect(await objects()).toEqual(await rowKeys())
  })

  it('refuses a file above the limit without leaving parts or objects behind', async () => {
    const before = await objects()
    const reply = await upload(app, editor, pageId, { name: 'huge.bin', body: Buffer.alloc(16 * 1024 * 1024 + 10, 1) })
    expect(reply.status).toBe(413)
    expect(await objects()).toEqual(before)
    expect(await openMultipartUploads()).toBe(0)
  })

  it('leaves nothing behind when the client goes away in the middle of an upload', async () => {
    const before = await objects()
    const rowsBefore = await rowKeys()
    const { port } = new URL(app.url)
    for (const size of [1000, 6 * 1024 * 1024]) {
      await new Promise<void>((resolve, reject) => {
        const socket = connect(Number(port), '127.0.0.1', () => {
          const boundary = 'xyz'
          socket.write(
            [
              `POST /api/v1/files?pageId=${pageId} HTTP/1.1`,
              'Host: localhost',
              `Cookie: ${editor.cookie}`,
              `X-CSRF-Token: ${editor.csrfToken}`,
              `Content-Type: multipart/form-data; boundary=${boundary}`,
              `Content-Length: ${size * 2}`,
              '',
              `--${boundary}`,
              'Content-Disposition: form-data; name="file"; filename="cut.bin"',
              'Content-Type: application/octet-stream',
              '',
              '',
            ].join('\r\n'),
          )
          socket.write(Buffer.alloc(size, 2), () => setTimeout(() => socket.destroy(), 300))
        })
        socket.on('close', () => resolve())
        socket.on('error', reject)
      })
      // The server notices the end of the connection on its own time.
      for (let i = 0; i < 50 && (await openMultipartUploads()) > 0; i++) await new Promise((r) => setTimeout(r, 100))
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(await rowKeys()).toEqual(rowsBefore)
    expect(await objects()).toEqual(before)
    expect(await openMultipartUploads()).toBe(0)
  })

  it('handles many uploads at the same time', async () => {
    const bodies = Array.from({ length: 24 }, (_, i) => png(10 + i, 20 + i, Buffer.alloc(50_000 + i, i)))
    const replies = await Promise.all(bodies.map((body, i) => upload(app, editor, pageId, { name: `${i}.png`, body })))
    expect(replies.map((r) => r.status)).toEqual(bodies.map(() => 201))
    const downloads = await Promise.all(replies.map((r) => download(app, editor, `/files/${r.body.id}`)))
    for (const [i, got] of downloads.entries()) expect(got.rawPayload.equals(bodies[i]!)).toBe(true)
    expect(await objects()).toEqual(await rowKeys())
  })

  it('answers with an error and keeps no row when the storage fails', async () => {
    const rowsBefore = await rowKeys()
    const storage = app.ctx.storage
    const put = storage.put
    storage.put = async () => {
      throw new Error('connection refused')
    }
    try {
      const reply = await upload(app, editor, pageId, { name: 'x.txt', body: Buffer.from('hello') })
      expect(reply.status).toBe(500)
    } finally {
      storage.put = put
    }
    expect(await rowKeys()).toEqual(rowsBefore)

    // Reading fails too while the storage is away; the row stays for later.
    const ok = await upload(app, editor, pageId, { name: 'y.txt', body: Buffer.from('hello') })
    const get = storage.get
    storage.get = async () => {
      throw new Error('connection refused')
    }
    try {
      expect((await download(app, editor, `/files/${ok.body.id}`)).statusCode).toBe(500)
    } finally {
      storage.get = get
    }
    expect((await download(app, editor, `/files/${ok.body.id}`)).body).toBe('hello')
  })
})
