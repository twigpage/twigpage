import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { newId } from '../../src/core/ids.ts'
import { removeStrayObjects } from '../../src/files/index.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { createPage, FakeDocs } from './support.ts'

const DAY = 86_400_000

/** Against the real S3 storage of the development services. */
describe('objects in the storage that no file knows about', () => {
  let app: TestApp
  let editor: TestUser
  let spaceId: string
  let pageId: string
  beforeAll(async () => {
    app = await createTestApp({
      storage: 's3',
      services: { docs: new FakeDocs().service() },
      config: { FILE_RETENTION_DAYS: '30' },
    })
    editor = await app.user('Editor')
    spaceId = await app.space({ [editor.id]: 'full' })
    pageId = await createPage(app, spaceId)
  })
  afterAll(() => app.close())

  const store = async () =>
    (await app.ctx.files.store(editor.actor, { pageId, name: 'a.txt', mime: '', body: Buffer.from('known') })).id
  const put = async (key: string) => {
    await app.ctx.storage.put(key, Buffer.from('lost'), { mime: 'text/plain' })
    return key
  }
  const keys = async () => {
    const found: string[] = []
    for await (const objects of app.ctx.storage.list('')) found.push(...objects.map((object) => object.key))
    return found.sort()
  }
  const inDays = (days: number) => new Date(Date.now() + days * DAY)

  it('are removed when they are old, and everything else stays', async () => {
    const known = await Promise.all([store(), store(), store(), store()])
    const lost = await put(`files/${newId()}`)
    const foreign = [await put('files/readme.txt'), await put(`backup/${newId()}`), await put(`files/${newId()}/x`)]
    const all = [...known.map((id) => `files/${id}`), lost, ...foreign].sort()

    expect(await removeStrayObjects(app.ctx)).toBe(0)
    expect(await removeStrayObjects(app.ctx, inDays(29))).toBe(0)
    expect(await keys()).toEqual(all)
    expect(await removeStrayObjects(app.ctx, inDays(31))).toBe(1)
    expect(await keys()).toEqual(all.filter((key) => key !== lost))
    expect(await removeStrayObjects(app.ctx, inDays(31))).toBe(0)
  })

  it('stay when they get their file in the last moment', async () => {
    await store()
    const id = newId()
    await put(`files/${id}`)
    const { storage } = app.ctx
    const list = storage.list.bind(storage)
    // The row is written after the first look at the table.
    storage.list = async function* (prefix) {
      yield* list(prefix)
      await app.ctx.db
        .insertInto('files')
        .values({
          id,
          page_id: pageId,
          storage_key: `files/${id}`,
          name: 'late.txt',
          mime: 'text/plain',
          size_bytes: 4,
          sha256: '',
        })
        .execute()
    }
    try {
      expect(await removeStrayObjects(app.ctx, inDays(31))).toBe(0)
    } finally {
      storage.list = list
    }
    expect(await keys()).toContain(`files/${id}`)
  })

  it('stay when the storage and the database hardly belong together', async () => {
    const logged = vi.spyOn(app.ctx.log, 'warn').mockImplementation(() => {})
    const known = await keys()
    const lost = await Promise.all(Array.from({ length: known.length + 1 }, () => put(`files/${newId()}`)))
    const all = [...known, ...lost].sort()
    expect(await removeStrayObjects(app.ctx, inDays(31))).toBe(0)
    expect(await keys()).toEqual(all)
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ stray: lost.length }), expect.any(String))
    logged.mockRestore()

    // The same list in small portions, as the storage gives a large one.
    const portions: string[][] = []
    for await (const objects of app.ctx.storage.list('', 3)) portions.push(objects.map((object) => object.key))
    expect(portions.length).toBe(Math.ceil(all.length / 3))
    expect(portions.flat().sort()).toEqual(all)
  })
})
