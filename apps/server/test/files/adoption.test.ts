import type { Page } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cleanUpFiles } from '../../src/files/index.ts'
import type { TestUser } from '../harness.ts'
import { full, type TreeTest, treeTest } from '../pages/helpers.ts'
import { download, imageBlock, png, upload } from './support.ts'

/** A file belongs to one page, but others may show it too. */
describe('files of a page that is deleted for good', () => {
  let t: TreeTest
  let reader: TestUser
  let admin: TestUser
  beforeAll(async () => {
    t = await treeTest({ real: true })
    reader = await t.app.user('Reader')
    admin = await t.app.user('Administrator', { admin: true })
  })
  afterAll(() => t.close())

  const fileOn = async (pageId: string) => {
    const reply = await upload(t.app, t.owner, pageId, { name: 'x.png', type: 'image/png', body: png(5, 5) })
    expect(reply.status).toBe(201)
    return (reply.body as { id: string }).id
  }
  const pageWith = (title: string, fileIds: string[], spaceId = t.spaceId) =>
    t.owner.ok<Page>('POST', '/pages', { spaceId, parentId: null, title, blocks: fileIds.map(imageBlock) })
  const purge = async (pageId: string) => {
    await t.owner.ok('DELETE', `/pages/${pageId}`)
    await admin.ok('DELETE', `/pages/${pageId}/permanently`)
  }
  const status = async (user: TestUser, fileId: string) => (await download(t.app, user, `/files/${fileId}`)).statusCode
  const fileRow = (id: string) =>
    t.app.ctx.db.selectFrom('files').select(['page_id', 'unused_since']).where('id', '=', id).executeTakeFirst()

  it('go to another page that shows them, and the rights of that page count', async () => {
    const space = await t.app.space({ [t.owner.id]: 'full', [reader.id]: 'view' }, 'For readers')
    const first = await t.page('First')
    const [shown, alone] = [await fileOn(first.id), await fileOn(first.id)]
    const second = await pageWith('Second', [shown], space)
    expect(await status(reader, shown)).toBe(404)

    await purge(first.id)
    await t.app.settle()
    expect(await fileRow(shown)).toEqual({ page_id: second.id, unused_since: null })
    expect(await status(t.owner, shown)).toBe(200)
    expect(await status(reader, shown)).toBe(200)
    await t.owner.ok('PUT', `/pages/${second.id}/grants`, { grants: [full(t.owner.id)] })
    expect(await status(reader, shown)).toBe(404)

    // What nobody shows waits for the clean-up.
    expect(await fileRow(alone)).toEqual({ page_id: null, unused_since: expect.any(Date) })
    expect(await status(t.owner, alone)).toBe(404)

    // The same again, from the second page to a third.
    const third = await pageWith('Third', [shown])
    await purge(second.id)
    await t.app.settle()
    expect(await fileRow(shown)).toEqual({ page_id: third.id, unused_since: null })
  })

  it('go rather to a page that people see than to one in the trash', async () => {
    const first = await t.page('First')
    const [both, trashOnly] = [await fileOn(first.id), await fileOn(first.id)]
    const trashed = await pageWith('Trashed', [both, trashOnly])
    const live = await pageWith('Live', [both])
    await t.owner.ok('DELETE', `/pages/${trashed.id}`)
    await purge(first.id)
    await t.app.settle()
    expect((await fileRow(both))?.page_id).toBe(live.id)
    expect((await fileRow(trashOnly))?.page_id).toBe(trashed.id)
    await t.owner.ok('POST', `/pages/${trashed.id}/restore`)
    expect(await status(t.owner, trashOnly)).toBe(200)
  })

  it('go to pages that use them as an icon, a cover or a value, also when a whole tree is deleted', async () => {
    const top = await t.page('Top')
    const child = await t.page('Child', top.id)
    const [icon, cover, inside] = [await fileOn(child.id), await fileOn(child.id), await fileOn(child.id)]
    await t.owner.ok('PATCH', `/pages/${top.id}`, { icon: `tp-file:${inside}` })
    const user = await t.page('Uses them')
    await t.owner.ok('PATCH', `/pages/${user.id}`, { icon: `tp-file:${icon}`, cover: `tp-file:${cover}` })
    await purge(top.id)
    await t.app.settle()
    expect((await fileRow(icon))?.page_id).toBe(user.id)
    expect((await fileRow(cover))?.page_id).toBe(user.id)
    expect((await fileRow(inside))?.page_id).toBeNull()
  })

  it('are found by the daily clean-up when only an old version shows them', async () => {
    const first = await t.page('First')
    const file = await fileOn(first.id)
    const second = await pageWith('Second', [file])
    await t.owner.ok('POST', `/pages/${second.id}/versions`, { name: 'With picture' })
    await t.app.ctx.docs.replaceAll(t.owner.actor, second.id, [{ type: 'paragraph', content: 'No picture' }], null)
    await t.app.ctx.docs.flush()
    await purge(first.id)
    await t.app.settle()
    expect((await fileRow(file))?.page_id).toBeNull()
    expect(await cleanUpFiles(t.app.ctx)).toMatchObject({ complete: true, adopted: 1 })
    expect(await fileRow(file)).toEqual({ page_id: second.id, unused_since: null })
  })

  it('reach every page when several trees are deleted at the same time', async () => {
    const sources = await Promise.all(Array.from({ length: 6 }, (_, i) => t.page(`Source ${i}`)))
    const files = await Promise.all(sources.map((page) => fileOn(page.id)))
    const users = await Promise.all(files.map((file, i) => pageWith(`User ${i}`, [file])))
    await Promise.all([...sources.map((page) => purge(page.id)), t.app.settle()])
    await t.app.settle()
    expect(await Promise.all(files.map(async (file) => (await fileRow(file))?.page_id))).toEqual(
      users.map((page) => page.id),
    )
  })
})
