import type { NewNode, Problem } from '@twigpage/importers'
import type { AccessInfo, Page, TreeNode } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { systemActor } from '../../src/core/actor.ts'
import { newId } from '../../src/core/ids.ts'
import { ServerTarget } from '../../src/imports/target.ts'
import type { TestUser } from '../harness.ts'
import { full, type TreeTest, treeTest } from '../pages/helpers.ts'

/** People go on working while an import runs, also on the pages it writes below. */
describe('an import while others change the tree', () => {
  let t: TreeTest
  /** Started the imports. */
  let admin: TestUser
  beforeAll(async () => {
    t = await treeTest({ real: true })
    admin = await t.app.user('Admin', { admin: true })
  })
  afterAll(() => t.close())

  const target = (parentId: string | null, spaceId = t.spaceId) => {
    const problems: Problem[] = []
    const importer = new ServerTarget({
      ctx: t.app.ctx,
      actor: systemActor('Import'),
      startedBy: admin.id,
      system: 'example',
      spaceId,
      parentId,
    })
    importer.setReporter((problem) => void problems.push(problem))
    return { importer, problems }
  }
  const node = (title: string, parentId: string | null = null): NewNode => ({
    sourceId: newId(),
    sourceUrl: 'https://source.example.com/page',
    parentId,
    title,
    icon: null,
    cover: null,
    createdAt: null,
    createdBy: null,
    updatedAt: null,
    updatedBy: null,
  })
  /** Holds the lock of the tree while `work` starts, so that everything in it waits in the order in which it came. */
  async function whileLocked<T>(work: () => Promise<T>): Promise<T> {
    const blocker = await t.app.ctx.pool.connect()
    try {
      await blocker.query('begin')
      await blocker.query('select pg_advisory_xact_lock(7318240002)')
      const result = work()
      await new Promise((resolve) => setTimeout(resolve, 400))
      await blocker.query('commit')
      return await result
    } finally {
      blocker.release()
    }
  }
  const pause = () => new Promise((resolve) => setTimeout(resolve, 150))

  it('puts a page elsewhere when its parent goes to the trash at that moment', async () => {
    const above = await t.page('Above')
    const parent = await t.page('Parent', above.id)
    const { importer, problems } = target(parent.id)
    const [, id] = await whileLocked(async () => {
      const trash = t.owner.ok('DELETE', `/pages/${parent.id}`)
      await pause()
      return Promise.all([trash, importer.createPage(node('Imported'))])
    })
    expect(await t.owner.ok<Page>('GET', `/pages/${id}`)).toMatchObject({ parentId: above.id, deletedAt: null })
    expect(problems).toMatchObject([{ kind: 'placed_elsewhere', pageId: id }])
  })

  it('arranges what is there when others create and delete pages at that moment', async () => {
    const parent = await t.page('To arrange')
    const { importer } = target(parent.id)
    const [a, b, c] = [
      await importer.createPage(node('A')),
      await importer.createPage(node('B')),
      await importer.createPage(node('C')),
    ]
    await whileLocked(async () => {
      const created = t.page('Added by a person', parent.id)
      await pause()
      return Promise.all([created, importer.arrangeChildren(parent.id, [c, a, b])])
    })
    const nodes = await t.owner.ok<TreeNode[]>('GET', `/spaces/${t.spaceId}/tree?parentId=${parent.id}`)
    expect(nodes.map((one) => one.title)).toEqual(['C', 'A', 'B', 'Added by a person'])
    const { rows } = await sql<{ n: number }>`select count(distinct position)::int as n from pages
      where parent_id = ${parent.id}::uuid`.execute(t.app.ctx.db)
    expect(rows[0]!.n).toBe(4)
    // Its parent was deleted for good.
    await expect(importer.arrangeChildren(newId(), [a])).resolves.toBeUndefined()
  })

  describe('that cannot put a page where it belongs', () => {
    let reader: TestUser
    let spaceId: string
    beforeAll(async () => {
      reader = await t.app.user('Reader')
      spaceId = await t.app.space({ [t.owner.id]: 'full', [reader.id]: 'view' })
    })
    const page = (title: string, parentId: string | null = null) => t.page(title, parentId, { spaceId })
    const restrict = (pageId: string) => t.owner.ok('PUT', `/pages/${pageId}/grants`, { grants: [full(t.owner.id)] })
    const status = async (user: TestUser, pageId: string) => (await user.request('GET', `/pages/${pageId}`)).status
    const grants = async (pageId: string) => {
      const { source, grants } = await t.owner.ok<AccessInfo>('GET', `/pages/${pageId}/grants`)
      return { kind: source.kind, names: grants.map((grant) => `${grant.name} ${grant.role}`) }
    }

    it('shows it to nobody who could not see that place in the trash', async () => {
      const above = await page('Above')
      const secret = await page('Secret', above.id)
      const inside = await page('Inside', secret.id)
      await restrict(secret.id)
      await t.owner.ok('DELETE', `/pages/${secret.id}`)

      const { importer, problems } = target(above.id, spaceId)
      const id = await importer.createPage(node('New inside', inside.id))
      const database = await importer.createDatabase(node('New database', secret.id))
      const below = await importer.createPage(node('Below the new one', id))
      const row = await importer.createRow(database, { ...node('Row'), template: false, rowNumber: null })
      for (const one of [id, database]) {
        expect(await t.owner.ok<Page>('GET', `/pages/${one}`)).toMatchObject({ parentId: above.id, restricted: true })
        expect(await grants(one)).toEqual({ kind: 'self', names: ['Owner full'] })
      }
      for (const one of [id, database, below, row]) expect(await status(reader, one)).toBe(404)
      expect(problems.map((problem) => problem.pageId)).toEqual([id, database])
      for (const { text } of problems) expect(text).toContain('It has the permissions it would have had there')
    })

    it('does the same for a page below a restricted database, where only rows can go', async () => {
      const database = await t.owner.ok<{ id: string }>('POST', '/databases', {
        spaceId,
        parentId: null,
        title: 'Restricted',
      })
      await restrict(database.id)
      const { importer, problems } = target(null, spaceId)
      const id = await importer.createPage(node('Page in a database', database.id))
      expect(await t.owner.ok<Page>('GET', `/pages/${id}`)).toMatchObject({ parentId: null, restricted: true })
      expect(await status(reader, id)).toBe(404)
      expect(problems).toMatchObject([{ kind: 'placed_elsewhere', pageId: id }])
    })

    it('does not close a page that everybody could have seen there, unless its new place is closed to them', async () => {
      const above = await page('Open above')
      const open = await page('Open', above.id)
      const closed = await page('Closed target')
      await restrict(closed.id)
      await t.owner.ok('DELETE', `/pages/${open.id}`)
      const nearby = await target(null, spaceId).importer.createPage(node('Still open', open.id))
      expect(await t.owner.ok<Page>('GET', `/pages/${nearby}`)).toMatchObject({ parentId: above.id, restricted: false })
      expect(await status(reader, nearby)).toBe(200)

      await t.owner.ok('DELETE', `/pages/${above.id}`)
      const inClosed = await target(closed.id, spaceId).importer.createPage(node('Goes into the target', open.id))
      expect(await t.owner.ok<Page>('GET', `/pages/${inClosed}`)).toMatchObject({ parentId: closed.id })
      expect(await status(reader, inClosed)).toBe(200)
    })

    it('treats the pages of a deleted space like those in the trash', async () => {
      const closed = await t.app.space({ [t.owner.id]: 'full' }, 'Goes away')
      const { importer, problems } = target(null, spaceId)
      const moved = node('Moved away')
      const parent = await importer.createPage(moved)
      const database = await importer.createDatabase(node('Database moved away'))
      for (const id of [parent, database])
        await t.owner.ok('POST', `/pages/${id}/move`, { spaceId: closed, parentId: null })
      expect(await importer.find(moved.sourceId)).toMatchObject({ id: parent, inTrash: false })
      await t.owner.ok('DELETE', `/spaces/${closed}?confirm=Goes%20away`)

      // The import neither writes into it nor brings it back.
      expect(await importer.find(moved.sourceId)).toMatchObject({ id: parent, inTrash: true, changedLocally: true })
      const row = { ...node('Row'), template: false, rowNumber: null }
      await expect(importer.createRow(database, row)).rejects.toThrow('in the trash')
      const id = await importer.createPage(node('New below it', parent))
      expect(await t.owner.ok<Page>('GET', `/pages/${id}`)).toMatchObject({ spaceId, parentId: null, restricted: true })
      expect(await grants(id)).toEqual({ kind: 'self', names: ['Owner full'] })
      expect(await status(reader, id)).toBe(404)
      expect(problems).toMatchObject([{ kind: 'placed_elsewhere', pageId: id }])
    })

    it('shows it only to whoever started the import when nobody can say any more who could see the place', async () => {
      const gone = await page('Gone for good')
      await restrict(gone.id)
      await t.owner.ok('DELETE', `/pages/${gone.id}`)
      await admin.ok('DELETE', `/pages/${gone.id}/permanently`)
      const { importer, problems } = target(gone.id, spaceId)
      for (const id of [await importer.createPage(node('A')), await importer.createPage(node('B', gone.id))]) {
        expect(await status(reader, id)).toBe(404)
        expect(await status(t.owner, id)).toBe(404)
        expect(await admin.ok<Page>('GET', `/pages/${id}`)).toMatchObject({
          parentId: null,
          restricted: true,
          role: 'full',
        })
      }
      for (const { text } of problems) expect(text).toContain('Only whoever started the import can see it')
    })
  })
})
