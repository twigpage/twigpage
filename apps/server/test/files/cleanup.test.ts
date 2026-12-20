import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { systemActor } from '../../src/core/actor.ts'
import { newId } from '../../src/core/ids.ts'
import { cleanUpFiles } from '../../src/files/index.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { createPage, download, FakeDocs, imageBlock, paragraph } from './support.ts'

const DAY = 86_400_000

/** A stored version whose document holds an image block with the file. */
function versionWith(fileId: string): Buffer {
  const doc = new Y.Doc()
  const container = new Y.XmlElement('blockContainer')
  container.setAttribute('id', newId())
  const image = new Y.XmlElement('image')
  image.setAttribute('url', `tp-file:${fileId}`)
  container.insert(0, [image])
  doc.getXmlFragment('document').insert(0, [container])
  return Buffer.from(Y.encodeStateAsUpdate(doc))
}

describe('file clean-up', () => {
  let app: TestApp
  let editor: TestUser
  let spaceId: string
  let pageId: string
  const docs = new FakeDocs()

  beforeAll(async () => {
    app = await createTestApp({
      storage: 's3',
      services: { docs: docs.service() },
      config: { FILE_RETENTION_DAYS: '30' },
    })
    editor = await app.user('Editor')
    spaceId = await app.space({ [editor.id]: 'full' })
    pageId = await createPage(app, spaceId)
  })
  afterAll(() => app.close())
  beforeEach(() => {
    docs.broken.clear()
  })

  /** A file that is two days old, past the grace period for new uploads. */
  async function oldFile(page = pageId, name = 'f.txt'): Promise<string> {
    const info = await app.ctx.files.store(editor.actor, { pageId: page, name, mime: '', body: Buffer.from(name) })
    await app.ctx.db
      .updateTable('files')
      .set({ created_at: new Date(Date.now() - 2 * DAY) })
      .where('id', '=', info.id)
      .execute()
    return info.id
  }
  const state = async (id: string) =>
    app.ctx.db.selectFrom('files').select(['unused_since']).where('id', '=', id).executeTakeFirst()
  const inStorage = async (id: string) => {
    try {
      const stream = await app.ctx.storage.get(`files/${id}`)
      stream.destroy()
      return true
    } catch {
      return false
    }
  }
  const age = (id: string, days: number) =>
    app.ctx.db
      .updateTable('files')
      .set({ unused_since: new Date(Date.now() - days * DAY) })
      .where('id', '=', id)
      .execute()

  it('keeps every file that is used anywhere and marks only the rest', async () => {
    const otherPage = await createPage(app, spaceId)
    const trashed = await createPage(app, spaceId)
    const purged = await createPage(app, spaceId)
    const ids = {
      document: await oldFile(),
      nested: await oldFile(),
      version: await oldFile(),
      property: await oldFile(),
      icon: await oldFile(),
      cover: await oldFile(),
      spaceIcon: await oldFile(),
      publish: await oldFile(),
      otherPage: await oldFile(),
      trash: await oldFile(trashed),
      comment: await oldFile(),
      unused: await oldFile(),
      purged: await oldFile(purged),
    }
    const fresh = (await app.ctx.files.store(editor.actor, { pageId, name: 'n', mime: '', body: Buffer.from('n') })).id

    docs.blocks.set(pageId, [
      imageBlock(ids.document),
      { ...paragraph('outer'), children: [{ ...paragraph('inner'), props: { url: `tp-file:${ids.nested}` } }] },
    ])
    docs.blocks.set(otherPage, [imageBlock(ids.otherPage)])
    docs.blocks.set(trashed, [imageBlock(ids.trash)])
    await app.ctx.db
      .insertInto('page_versions')
      .values({
        id: newId(),
        page_id: pageId,
        kind: 'auto',
        title: 'Old',
        ydoc: versionWith(ids.version),
        schema_version: 1,
        revision: 1,
      })
      .execute()
    await app.ctx.db
      .updateTable('pages')
      .set({
        properties: JSON.stringify({ files: [ids.property] }),
        icon: `tp-file:${ids.icon}`,
        cover: `tp-file:${ids.cover}`,
      })
      .where('id', '=', pageId)
      .execute()
    await app.ctx.db.updateTable('pages').set({ deleted_at: new Date() }).where('id', '=', trashed).execute()
    await app.ctx.db
      .updateTable('spaces')
      .set({ icon: `tp-file:${ids.spaceIcon}` })
      .where('id', '=', spaceId)
      .execute()
    await app.ctx.db
      .insertInto('publish_sites')
      .values({
        id: newId(),
        root_page_id: pageId,
        name: 'Site',
        config: JSON.stringify({ logoFileId: ids.publish, faviconFileId: null }),
      })
      .execute()
    const threadId = newId()
    await app.ctx.db.insertInto('comment_threads').values({ id: threadId, page_id: pageId }).execute()
    await app.ctx.db
      .insertInto('comments')
      .values({ id: newId(), thread_id: threadId, body: `see [file](/api/v1/files/${ids.comment}/x)` })
      .execute()
    // Deleting a page for good keeps its files, without a page.
    await app.ctx.db.deleteFrom('pages').where('id', '=', purged).execute()
    expect(
      await app.ctx.db.selectFrom('files').select('page_id').where('id', '=', ids.purged).executeTakeFirst(),
    ).toEqual({ page_id: null })

    const result = await cleanUpFiles(app.ctx)
    expect(result).toMatchObject({ complete: true, marked: 2, deleted: 0 })
    for (const [what, id] of Object.entries(ids)) {
      const expected = what === 'unused' || what === 'purged'
      expect((await state(id))?.unused_since !== null, what).toBe(expected)
    }
    expect((await state(fresh))?.unused_since).toBeNull()

    // Not yet: the retention period has not passed.
    expect((await cleanUpFiles(app.ctx)).deleted).toBe(0)
    await age(ids.unused, 31)
    await age(ids.purged, 31)
    const later = await cleanUpFiles(app.ctx)
    expect(later.deleted).toBe(2)
    expect(await state(ids.unused)).toBeUndefined()
    expect(await inStorage(ids.unused)).toBe(false)
    expect(await inStorage(ids.purged)).toBe(false)
    expect(await inStorage(ids.document)).toBe(true)
  })

  it('marks and deletes nothing while one document cannot be read', async () => {
    const unused = await oldFile()
    const longUnused = await oldFile()
    await age(longUnused, 40)
    const broken = await createPage(app, spaceId)
    docs.broken.add(broken)
    const result = await cleanUpFiles(app.ctx)
    expect(result).toMatchObject({ complete: false, marked: 0, deleted: 0 })
    expect((await state(unused))?.unused_since).toBeNull()
    expect(await state(longUnused)).toBeDefined()
    expect(await inStorage(longUnused)).toBe(true)
    // A damaged version blocks the run the same way.
    docs.broken.clear()
    await app.ctx.db
      .insertInto('page_versions')
      .values({
        id: newId(),
        page_id: pageId,
        kind: 'auto',
        title: 'Damaged',
        ydoc: Buffer.from([0xff, 0xff, 0xff, 0x01, 0x02]),
        schema_version: 1,
        revision: 2,
      })
      .execute()
    expect((await cleanUpFiles(app.ctx)).complete).toBe(false)
    await app.ctx.db.deleteFrom('page_versions').where('title', '=', 'Damaged').execute()
    await app.ctx.db.deleteFrom('pages').where('id', '=', broken).execute()
  })

  it('clears a wrong mark when the file is opened, used again, or its page changes', async () => {
    const opened = await oldFile()
    const reused = await oldFile()
    const edited = await oldFile()
    await cleanUpFiles(app.ctx)
    for (const id of [opened, reused, edited]) expect((await state(id))?.unused_since).not.toBeNull()

    expect((await download(app, editor, `/files/${opened}`)).statusCode).toBe(200)
    expect((await state(opened))?.unused_since).toBeNull()

    const blocks = docs.blocks.get(pageId) ?? []
    docs.blocks.set(pageId, [...blocks, imageBlock(reused)])
    const result = await cleanUpFiles(app.ctx)
    expect(result.cleared).toBeGreaterThanOrEqual(1)
    expect((await state(reused))?.unused_since).toBeNull()

    // A save of the page clears the mark at once, before the next daily run.
    docs.blocks.set(pageId, [...(docs.blocks.get(pageId) ?? []), imageBlock(edited)])
    await app.ctx.transaction(systemActor(), (tx) => tx.emit('page.content_changed', { pageId, spaceId, revision: 2 }))
    await app.ctx.bus.idle()
    expect((await state(edited))?.unused_since).toBeNull()
  })

  it('keeps rows when deleting from storage fails, and deletes them on the next run', async () => {
    const doomed = await oldFile()
    await cleanUpFiles(app.ctx)
    await age(doomed, 31)
    const storage = app.ctx.storage
    const remove = storage.delete
    storage.delete = async () => {
      throw new Error('storage unavailable')
    }
    try {
      await expect(cleanUpFiles(app.ctx)).rejects.toThrow('storage unavailable')
    } finally {
      storage.delete = remove
    }
    expect(await state(doomed)).toBeDefined()
    expect((await cleanUpFiles(app.ctx)).deleted).toBe(1)
    expect(await state(doomed)).toBeUndefined()
    expect(await inStorage(doomed)).toBe(false)
  })
})
