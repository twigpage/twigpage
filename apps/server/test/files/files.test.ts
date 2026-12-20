import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { MemoryStorage } from '../../src/files/storage.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { createPage, download, FakeDocs, png, setGrants, upload } from './support.ts'

describe('files', () => {
  let app: TestApp
  let editor: TestUser
  let viewer: TestUser
  let outsider: TestUser
  let spaceId: string
  let pageId: string
  const docs = new FakeDocs()

  beforeAll(async () => {
    app = await createTestApp({ services: { docs: docs.service() }, config: { MAX_UPLOAD_MB: '1' } })
    editor = await app.user('Editor')
    viewer = await app.user('Viewer')
    outsider = await app.user('Outsider')
    spaceId = await app.space({ [editor.id]: 'full', [viewer.id]: 'view' })
    pageId = await createPage(app, spaceId)
  })
  afterAll(() => app.close())

  const storage = () => app.ctx.storage as MemoryStorage

  it('stores an upload with type, size, checksum and dimensions, and serves it with safe headers', async () => {
    const body = png(640, 480, Buffer.alloc(1000, 1))
    const reply = await upload(app, editor, pageId, { name: 'photo.png', type: 'image/png', body })
    expect(reply.status).toBe(201)
    const info = reply.body
    expect(info).toMatchObject({
      pageId,
      name: 'photo.png',
      mime: 'image/png',
      sizeBytes: body.length,
      width: 640,
      height: 480,
      ref: `tp-file:${info.id}`,
      url: `/api/v1/files/${info.id}/photo.png`,
    })
    const row = await app.ctx.db.selectFrom('files').selectAll().where('id', '=', info.id).executeTakeFirstOrThrow()
    expect(row.sha256).toBe((await import('node:crypto')).createHash('sha256').update(body).digest('hex'))

    const got = await download(app, viewer, `/files/${info.id}/photo.png`)
    expect(got.statusCode).toBe(200)
    expect(got.rawPayload.equals(body)).toBe(true)
    expect(got.headers['content-type']).toBe('image/png')
    expect(got.headers['content-disposition']).toMatch(/^inline; filename="photo.png"/)
    expect(got.headers['x-content-type-options']).toBe('nosniff')
    expect(got.headers['cache-control']).toBe('private, no-cache')
    expect(got.headers['content-security-policy']).toContain('sandbox')
    expect(got.headers.etag).toBe(`"${row.sha256}"`)

    const again = await download(app, viewer, `/files/${info.id}`, { 'if-none-match': got.headers.etag as string })
    expect(again.statusCode).toBe(304)
    expect(again.rawPayload.length).toBe(0)

    const forced = await download(app, viewer, `/files/${info.id}?download`)
    expect(forced.headers['content-disposition']).toMatch(/^attachment;/)
  })

  it('answers range requests for video', async () => {
    const body = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(5000, 7)])
    for (let i = 0; i < body.length; i++) body[i + 20] = i % 251
    const { body: info } = await upload(app, editor, pageId, { name: 'clip.mp4', body: body.subarray(0, 5000) })
    expect(info.mime).toBe('video/mp4')
    const data = body.subarray(0, 5000)
    const part = await download(app, viewer, `/files/${info.id}`, { range: 'bytes=100-199' })
    expect(part.statusCode).toBe(206)
    expect(part.headers['content-range']).toBe('bytes 100-199/5000')
    expect(part.rawPayload.equals(data.subarray(100, 200))).toBe(true)
    const open = await download(app, viewer, `/files/${info.id}`, { range: 'bytes=4990-' })
    expect(open.rawPayload.equals(data.subarray(4990))).toBe(true)
    const suffix = await download(app, viewer, `/files/${info.id}`, { range: 'bytes=-10' })
    expect(suffix.headers['content-range']).toBe('bytes 4990-4999/5000')
    const beyond = await download(app, viewer, `/files/${info.id}`, { range: 'bytes=6000-7000' })
    expect(beyond.statusCode).toBe(416)
    expect(beyond.headers['content-range']).toBe('bytes */5000')
    const stale = await download(app, viewer, `/files/${info.id}`, { range: 'bytes=0-9', 'if-range': '"old"' })
    expect(stale.statusCode).toBe(200)
    expect(stale.rawPayload.length).toBe(5000)
  })

  it('recognises disguised and hostile content and never serves it inline', async () => {
    const cases = [
      {
        name: 'cat.png',
        type: 'image/png',
        body: '<html><body><script>alert(1)</script></body></html>',
        mime: 'text/html',
      },
      { name: 'x.jpg', type: 'image/jpeg', body: '  <!DOCTYPE html><p>hi', mime: 'text/html' },
      {
        name: 'logo.svg',
        type: 'image/svg+xml',
        body: '<?xml version="1.0"?><!-- c --><svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"><script>alert(1)</script></svg>',
        mime: 'image/svg+xml',
      },
      { name: 'notes.txt', type: 'text/plain', body: 'Hello <script>alert(1)</script>', mime: 'text/html' },
      { name: 'data.xml', type: 'text/plain', body: '<?xml version="1.0"?><root/>', mime: 'application/xml' },
      { name: 'page.pdf', type: 'application/pdf', body: 'not a pdf at all', mime: 'text/plain' },
    ]
    for (const c of cases) {
      const reply = await upload(app, editor, pageId, { name: c.name, type: c.type, body: Buffer.from(c.body) })
      expect(reply.status, c.name).toBe(201)
      expect(reply.body.mime, c.name).toBe(c.mime)
      const got = await download(app, viewer, `/files/${reply.body.id}`)
      expect(got.headers['x-content-type-options']).toBe('nosniff')
      if (c.mime !== 'text/plain') {
        expect(got.headers['content-disposition'], c.name).toMatch(/^attachment;/)
        expect(got.headers['content-security-policy'], c.name).toMatch(/sandbox/)
        expect(got.headers['content-security-policy'], c.name).toMatch(/default-src 'none'/)
      } else {
        expect(got.headers['content-type']).toBe('text/plain; charset=utf-8')
      }
    }
  })

  it('keeps polyglots in the type their header claims, served with nosniff and a sandbox', async () => {
    const gifScript = Buffer.from(
      'GIF89a/*\x00\x00\x00\x00*/=1;alert(document.domain)//<html><script>alert(1)</script>',
    )
    const reply = await upload(app, editor, pageId, { name: 'a.html', type: 'text/html', body: gifScript })
    expect(reply.body.mime).toBe('image/gif')
    const got = await download(app, viewer, `/files/${reply.body.id}`)
    expect(got.headers['content-type']).toBe('image/gif')
    expect(got.headers['content-security-policy']).toContain('sandbox')
    const pngHtml = png(1, 1, Buffer.from('<html><script>alert(1)</script></html>'))
    expect((await upload(app, editor, pageId, { name: 'x.html', body: pngHtml })).body.mime).toBe('image/png')
    const pdf = await upload(app, editor, pageId, { name: 'doc.pdf', body: Buffer.from('%PDF-1.4\n<script>') })
    expect(pdf.body.mime).toBe('application/pdf')
    const pdfGot = await download(app, viewer, `/files/${pdf.body.id}`)
    expect(pdfGot.headers['content-disposition']).toMatch(/^inline/)
    expect(pdfGot.headers['content-security-policy']).toContain("default-src 'none'")
  })

  it('cleans file names and encodes them correctly in headers', async () => {
    const service = app.ctx.files
    const evil = await service.store(editor.actor, {
      pageId,
      name: '../../etc/a"b\r\nX-Evil: 1\u202egnp.txt',
      mime: 'image/png',
      body: Buffer.from('plain'),
    })
    expect(evil.name).toBe('a"bX-Evil: 1gnp.txt')
    const got = await download(app, viewer, `/files/${evil.id}`)
    expect(got.headers['x-evil']).toBeUndefined()
    expect(got.headers['content-disposition']).toBe(
      `inline; filename="a_bX-Evil: 1gnp.txt"; filename*=UTF-8''a%22bX-Evil%3A%201gnp.txt`,
    )
    const windows = await service.store(editor.actor, {
      pageId,
      name: 'C:\\Users\\x\\report.txt',
      mime: '',
      body: Buffer.from('x'),
    })
    expect(windows.name).toBe('report.txt')
    expect((await service.store(editor.actor, { pageId, name: '..', mime: '', body: Buffer.from('x') })).name).toBe(
      'file',
    )

    const unicode = await upload(app, editor, pageId, {
      name: '',
      rawFilename: `filename*=UTF-8''${encodeURIComponent('Bericht über Größe 📄.txt')}`,
      body: Buffer.from('Grüße'),
    })
    expect(unicode.body.name).toBe('Bericht über Größe 📄.txt')
    expect(unicode.body.url).toBe(`/api/v1/files/${unicode.body.id}/${encodeURIComponent('Bericht über Größe 📄.txt')}`)
    const header = (await download(app, viewer, unicode.body.url.replace('/api/v1', ''))).headers['content-disposition']
    expect(header).toBe(
      `inline; filename="Bericht _ber Gr__e _.txt"; filename*=UTF-8''Bericht%20%C3%BCber%20Gr%C3%B6%C3%9Fe%20%F0%9F%93%84.txt`,
    )
  })

  it('checks the page permission on upload and on every download', async () => {
    const { body: info } = await upload(app, editor, pageId, { name: 'a.txt', body: Buffer.from('secret') })
    expect((await upload(app, viewer, pageId, { name: 'b.txt', body: Buffer.from('x') })).status).toBe(403)
    expect((await upload(app, outsider, pageId, { name: 'b.txt', body: Buffer.from('x') })).status).toBe(404)
    expect((await download(app, outsider, `/files/${info.id}`)).statusCode).toBe(404)
    expect((await download(app, viewer, `/files/${info.id}`)).statusCode).toBe(200)

    const token = await editor.token('read')
    const byToken = await app.http.inject({
      method: 'POST',
      url: `/api/v1/files?pageId=${pageId}`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'multipart/form-data; boundary=x' },
      payload: '--x\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nhi\r\n--x--\r\n',
    })
    expect(byToken.statusCode).toBe(403)

    // The viewer loses access after the upload: the file is gone for them, as if it never existed.
    const hidden = await createPage(app, spaceId, { grants: { [editor.id]: 'full', [viewer.id]: 'view' } })
    const { body: second } = await upload(app, editor, hidden, { name: 'c.txt', body: Buffer.from('later') })
    expect((await download(app, viewer, `/files/${second.id}`)).statusCode).toBe(200)
    await setGrants(app, hidden, { [editor.id]: 'full' })
    const refused = await download(app, viewer, `/files/${second.id}/c.txt`)
    expect(refused.statusCode).toBe(404)
    expect(refused.json().error.code).toBe('not_found')
    expect((await download(app, editor, `/files/${second.id}`)).statusCode).toBe(200)
    // Unknown and malformed ids answer the same way as hidden ones.
    expect((await download(app, viewer, '/files/0190a0a0-0000-7000-8000-000000000000')).statusCode).toBe(404)
  })

  it('refuses files above the limit and leaves nothing behind', async () => {
    const before = storage().objects.size
    const rows = await app.ctx.db.selectFrom('files').select('id').execute()
    const big = Buffer.alloc(1024 * 1024 + 1, 0x41)
    const reply = await upload(app, editor, pageId, { name: 'big.txt', body: big })
    expect(reply.status).toBe(413)
    expect(reply.body.error.code).toBe('too_large')
    // Through the service, without the multipart parser's own limit.
    await expect(
      app.ctx.files.store(editor.actor, { pageId, name: 'big.bin', mime: '', body: Readable.from([big]) }),
    ).rejects.toMatchObject({ code: 'too_large' })
    expect(storage().objects.size).toBe(before)
    expect(await app.ctx.db.selectFrom('files').select('id').execute()).toHaveLength(rows.length)
    // Exactly at the limit is fine.
    const exact = await upload(app, editor, pageId, { name: 'exact.txt', body: big.subarray(1) })
    expect(exact.status).toBe(201)
  })

  it('refuses requests without a file and with another content type', async () => {
    const none = await editor.request('POST', `/files?pageId=${pageId}`, { file: 'x' })
    expect(none.status).toBe(415)
    const empty = await app.http.inject({
      method: 'POST',
      url: `/api/v1/files?pageId=${pageId}`,
      headers: {
        cookie: editor.cookie,
        'x-csrf-token': editor.csrfToken,
        'content-type': 'multipart/form-data; boundary=x',
      },
      payload: '--x\r\nContent-Disposition: form-data; name="note"\r\n\r\nhi\r\n--x--\r\n',
    })
    expect(empty.statusCode).toBe(400)
  })

  it('stores the same import source only once, and copies files to another page', async () => {
    const first = await app.ctx.files.store(editor.actor, {
      pageId,
      name: 'imported.txt',
      mime: '',
      body: Buffer.from('one'),
      sourceId: 'src-1',
    })
    const again = await app.ctx.files.store(editor.actor, {
      pageId,
      name: 'imported.txt',
      mime: '',
      body: Buffer.from('one'),
      sourceId: 'src-1',
    })
    expect(again.id).toBe(first.id)
    // Replaced in the source under the same id: the new content counts.
    const replaced = await app.ctx.files.store(editor.actor, {
      pageId,
      name: 'imported.txt',
      mime: '',
      body: Buffer.from('two'),
      sourceId: 'src-1',
    })
    expect(replaced.id).not.toBe(first.id)
    expect((await download(app, viewer, `/files/${replaced.id}`)).body).toBe('two')

    const target = await createPage(app, spaceId)
    const hidden = await createPage(app, spaceId, { grants: { [outsider.id]: 'full' } })
    const secret = await app.ctx.files.store(outsider.actor, {
      pageId: hidden,
      name: 's.txt',
      mime: '',
      body: Buffer.from('s'),
    })
    const copies = await app.ctx.files.copyTo(editor.actor, [first.id, secret.id, 'not-an-id'], target)
    expect([...copies.keys()]).toEqual([first.id])
    const copy = (await app.ctx.files.info([copies.get(first.id)!])).get(copies.get(first.id)!)!
    expect(copy).toMatchObject({ pageId: target, name: 'imported.txt', sizeBytes: 3 })
    const got = await download(app, viewer, `/files/${copy.id}`)
    expect(got.body).toBe('one')
    await expect(app.ctx.files.copyTo(viewer.actor, [first.id], target)).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('handles many uploads at the same time', async () => {
    const bodies = Array.from({ length: 30 }, (_, i) => png(i + 1, i + 2, Buffer.alloc(2000 + i, i)))
    const replies = await Promise.all(bodies.map((body, i) => upload(app, editor, pageId, { name: `p${i}.png`, body })))
    for (const [i, reply] of replies.entries()) {
      expect(reply.status).toBe(201)
      expect(reply.body).toMatchObject({ width: i + 1, height: i + 2, sizeBytes: bodies[i]!.length })
    }
    const downloads = await Promise.all(replies.map((r) => download(app, viewer, `/files/${r.body.id}`)))
    for (const [i, got] of downloads.entries()) expect(got.rawPayload.equals(bodies[i]!)).toBe(true)
  })

  it('leaves nothing behind when the storage fails', async () => {
    const before = await app.ctx.db.selectFrom('files').select('id').execute()
    const original = storage().put.bind(storage())
    storage().put = async () => {
      throw new Error('storage is down')
    }
    try {
      const reply = await upload(app, editor, pageId, { name: 'x.txt', body: Buffer.from('x') })
      expect(reply.status).toBe(500)
      expect(reply.body.error.message).toBe('Something went wrong.')
    } finally {
      storage().put = original
    }
    expect(await app.ctx.db.selectFrom('files').select('id').execute()).toHaveLength(before.length)
  })
})
