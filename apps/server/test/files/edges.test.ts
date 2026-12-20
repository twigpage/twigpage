import { Readable } from 'node:stream'
import type { FileInfo, Page } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { MemoryStorage } from '../../src/files/storage.ts'
import { type TreeTest, treeTest } from '../pages/helpers.ts'
import { download, png, upload } from './support.ts'

/** Files together with the real documents and pages. */
describe('files at the edges', () => {
  let t: TreeTest
  beforeAll(async () => {
    t = await treeTest({ real: true })
  })
  afterAll(() => t.close())

  const storage = () => t.app.ctx.storage as MemoryStorage

  it('serves files with long names under the address it gives out', async () => {
    const page = await t.page('Long names')
    for (const name of [
      `${'a'.repeat(196)}.txt`,
      `${'報告書'.repeat(20)}.txt`,
      `${'😀'.repeat(196)}.txt`,
      '100 % #1?.txt',
    ]) {
      const info: FileInfo = await t.app.ctx.files.store(t.owner.actor, {
        pageId: page.id,
        name,
        mime: 'text/plain',
        body: Buffer.from('content'),
      })
      expect(info.name).toBe(name)
      const got = await download(t.app, t.owner, info.url.replace('/api/v1', ''))
      expect(got.statusCode, name).toBe(200)
      expect(got.body).toBe('content')
    }
  })

  it('leaves no copies in storage when copying a page fails', async () => {
    const source = await t.page('With picture')
    const { body: info } = await upload(t.app, t.owner, source.id, { name: 'p.png', body: png(10, 10) })
    await t.owner.ok('POST', `/pages/${source.id}/edits`, {
      operations: [{ op: 'append', blocks: [{ type: 'image', props: { url: info.ref, name: 'p.png' } }] }],
    })
    const before = storage().objects.size
    const createPrepared = t.app.ctx.docs.createPrepared
    // Fails after the files were copied.
    t.app.ctx.docs.createPrepared = async () => {
      throw new Error('Copying the document failed')
    }
    try {
      expect((await t.owner.request('POST', `/pages/${source.id}/duplicate`, {})).status).toBe(500)
    } finally {
      t.app.ctx.docs.createPrepared = createPrepared
    }
    await t.app.settle()
    expect(storage().objects.size).toBe(before)
    const copied = await t.owner.ok<Page>('POST', `/pages/${source.id}/duplicate`, {})
    expect(copied.title).toBe('With picture (copy)')
    expect(storage().objects.size).toBe(before + 1)
  })

  it('answers with a JSON error when the storage is away', async () => {
    const page = await t.page('Outage')
    const { body: info } = await upload(t.app, t.owner, page.id, { name: 'p.png', body: png(10, 10) })
    const get = storage().get
    storage().get = async () => {
      throw new Error('connect ECONNREFUSED')
    }
    try {
      const got = await download(t.app, t.owner, `/files/${info.id}`)
      expect(got.statusCode).toBe(500)
      expect(got.json()).toEqual({ error: { code: 'internal', message: 'Something went wrong.' } })
      expect(got.headers['content-disposition']).toBeUndefined()
      expect(got.headers.etag).toBeUndefined()
    } finally {
      storage().get = get
    }
    expect((await download(t.app, t.owner, `/files/${info.id}`)).statusCode).toBe(200)
  })

  it('ends a download whose source breaks off', async () => {
    const page = await t.page('Broken source')
    const { body: info } = await upload(t.app, t.owner, page.id, { name: 'p.png', body: png(10, 10) })
    const get = storage().get
    storage().get = async () =>
      Readable.from(
        (async function* () {
          yield Buffer.alloc(5)
          throw new Error('socket hang up')
        })(),
      )
    try {
      await expect(download(t.app, t.owner, `/files/${info.id}`)).rejects.toThrow()
    } finally {
      storage().get = get
    }
  })
})
