import type { FileInfo, Page } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { MemoryStorage } from '../../src/files/storage.ts'
import { type TreeTest, treeTest } from './helpers.ts'

/** Copying files takes as long as the storage needs. Meanwhile the tree must stay open to everybody else. */
describe('copies of pages with files', () => {
  let t: TreeTest
  beforeAll(async () => {
    t = await treeTest({ real: true })
  })
  afterAll(() => t.close())

  const storage = () => t.app.ctx.storage as MemoryStorage
  const fileBlock = (info: FileInfo) => ({ type: 'file', props: { url: info.ref, name: info.name } })
  const addFile = async (pageId: string, name: string) => {
    const info = await t.app.ctx.files.store(t.owner.actor, {
      pageId,
      name,
      mime: 'text/plain',
      body: Buffer.from(`Content of ${name}`),
    })
    await t.owner.ok('POST', `/pages/${pageId}/edits`, { operations: [{ op: 'append', blocks: [fileBlock(info)] }] })
    return info
  }
  /** Stops writing to the storage until `release`; `reached` resolves when the first write waits. */
  const hang = () => {
    const { put } = storage()
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const reached = new Promise<void>((resolve) => {
      storage().put = async (key, body) => {
        resolve()
        await released
        return put.call(storage(), key, body)
      }
    })
    return {
      reached,
      release: () => {
        storage().put = put
        release()
      },
    }
  }
  const soon = <T>(promise: Promise<T>): Promise<T | 'still waiting'> =>
    Promise.race([promise, new Promise<'still waiting'>((resolve) => setTimeout(() => resolve('still waiting'), 3000))])
  const filesOf = (pageId: string) =>
    t.app.ctx.db
      .selectFrom('files')
      .select(['name', 'storage_key'])
      .where('page_id', '=', pageId)
      .orderBy('name')
      .execute()
  const orphans = async () => {
    const rows = await t.app.ctx.db.selectFrom('files').select('storage_key').execute()
    const known = new Set(rows.map((row) => row.storage_key))
    return [...storage().objects.keys()].filter((key) => !known.has(key))
  }

  it('lets others change the tree while the files are copied', async () => {
    const source = await t.page('With files')
    const child = await t.page('Child', source.id)
    await addFile(source.id, 'a.txt')
    const shared = await addFile(child.id, 'b.txt')
    // The same file on two pages: each copy gets its own.
    await t.owner.ok('POST', `/pages/${source.id}/edits`, {
      operations: [{ op: 'append', blocks: [fileBlock(shared)] }],
    })
    const { reached, release } = hang()
    const copying = t.owner.request<Page>('POST', `/pages/${source.id}/duplicate`, { withChildren: true })
    await reached
    const meanwhile = await soon(t.owner.request('POST', '/pages', { spaceId: t.spaceId, title: 'Meanwhile' }))
    // A file that comes too late for the preparation is copied as well.
    const late = meanwhile === 'still waiting' ? null : addFile(child.id, 'late.txt')
    await new Promise((resolve) => setTimeout(resolve, 300))
    release()
    const copy = await copying
    expect(meanwhile).toMatchObject({ status: 200 })
    await late
    expect(copy.status).toBe(200)
    expect((await filesOf(copy.body.id)).map((row) => row.name)).toEqual(['a.txt', 'b.txt'])
    const [copiedChild] = await t.owner.ok<{ id: string }[]>(
      'GET',
      `/spaces/${t.spaceId}/tree?parentId=${copy.body.id}`,
    )
    expect((await filesOf(copiedChild!.id)).map((row) => row.name)).toContain('b.txt')
    for (const row of [...(await filesOf(copy.body.id)), ...(await filesOf(copiedChild!.id))])
      expect(storage().objects.get(row.storage_key)?.toString()).toBe(`Content of ${row.name}`)
    expect(await orphans()).toEqual([])
  })

  it('lets others change the tree while a page is created from a template with files', async () => {
    const database = await t.owner.ok<{ id: string }>('POST', '/databases', {
      spaceId: t.spaceId,
      parentId: null,
      title: 'Reports',
    })
    const template = await t.owner.ok<{ id: string }>('POST', `/databases/${database.id}/templates`, { title: 'Form' })
    await addFile(template.id, 'form.txt')
    const { reached, release } = hang()
    const creating = t.owner.request<Page>('POST', '/pages', {
      spaceId: t.spaceId,
      parentId: database.id,
      title: 'Filled in',
      templateId: template.id,
    })
    await reached
    const meanwhile = await soon(t.owner.request('POST', '/pages', { spaceId: t.spaceId, title: 'Also meanwhile' }))
    release()
    const row = await creating
    expect(meanwhile).toMatchObject({ status: 200 })
    expect((await filesOf(row.body.id)).map((file) => file.name)).toEqual(['form.txt'])
    expect(await orphans()).toEqual([])
  })

  it('leaves nothing in the storage of pages that were gone before the copy began', async () => {
    const source = await t.page('Shrinks')
    const child = await t.page('Goes away', source.id)
    await addFile(child.id, 'gone.txt')
    const { reached, release } = hang()
    const copying = t.owner.request<Page>('POST', `/pages/${source.id}/duplicate`, { withChildren: true })
    await reached
    const deleted = await soon(t.owner.request('DELETE', `/pages/${child.id}`))
    release()
    expect((await copying).status).toBe(200)
    expect(deleted).toMatchObject({ status: 200 })
    expect(await orphans()).toEqual([])
  })

  it('refuses before it copies anything when the copy has no place', async () => {
    const reader = await t.app.user('Reader')
    const page = await t.page('Read only')
    await addFile(page.id, 'r.txt')
    await t.owner.ok('PUT', `/pages/${page.id}/grants`, {
      grants: [
        { subject: { kind: 'user', id: t.owner.id }, role: 'full' },
        { subject: { kind: 'user', id: reader.id }, role: 'view' },
      ],
    })
    const before = storage().objects.size
    expect([403, 404]).toContain((await reader.request('POST', `/pages/${page.id}/duplicate`, {})).status)
    expect(storage().objects.size).toBe(before)
  })
})
