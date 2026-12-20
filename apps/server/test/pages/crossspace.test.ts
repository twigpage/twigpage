import type { Database, NotificationList, Property, QueryResult, TreeNode } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newId } from '../../src/core/ids.ts'
import { download, png, upload } from '../files/support.ts'
import type { TestUser } from '../harness.ts'
import { type TreeTest, treeTest } from './helpers.ts'

/** A page that moves to another space takes everything that hangs on it along, and only the new readers see it. */
describe('moving a page to another space with the real services', () => {
  let t: TreeTest
  let aOnly: TestUser
  let bReader: TestUser
  let other: string

  const values = async (user: TestUser, databaseId: string, rowId: string, propertyId: string) => {
    const result = await user.ok<QueryResult>('POST', `/databases/${databaseId}/query`, { limit: 500 })
    return result.rows.find((row) => row.id === rowId)?.properties[propertyId]
  }

  beforeAll(async () => {
    t = await treeTest({ real: true })
    aOnly = await t.app.user('Space A editor')
    bReader = await t.app.user('Space B reader')
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: aOnly.id, role: 'edit' })
      .execute()
    other = await t.app.space({ [t.owner.id]: 'full', [bReader.id]: 'view' }, 'Space B')
  })
  afterAll(() => t.close())

  it('keeps files, comments, favourites, watches, publishing paths and relations right', async () => {
    const top = await t.page('Mover')
    const child = await t.page('Mover child', top.id)
    const reply = await upload(t.app, t.owner, child.id, { name: 'photo.png', type: 'image/png', body: png(4, 4) })
    const fileId = (reply.body as { id: string }).id
    await t.owner.ok('POST', `/pages/${top.id}/threads`, { body: 'A remark' })
    await aOnly.ok('PUT', `/me/favorites/${top.id}`, {})
    await aOnly.ok('PUT', `/pages/${top.id}/watch`)

    const siteId = newId()
    await t.app.ctx.db
      .insertInto('publish_sites')
      .values({ id: siteId, root_page_id: top.id, name: 'Site', config: JSON.stringify({}) })
      .execute()
    await t.app.ctx.db
      .insertInto('publish_paths')
      .values({ site_id: siteId, page_id: child.id, path: 'mover/child' })
      .execute()

    const stays = await t.owner.ok<Database>('POST', '/databases', {
      spaceId: t.spaceId,
      parentId: null,
      title: 'Stays',
    })
    const moves = await t.owner.ok<Database>('POST', '/databases', {
      spaceId: t.spaceId,
      parentId: top.id,
      title: 'Moves',
    })
    const link = await t.owner.ok<Property>('POST', `/databases/${moves.id}/properties`, {
      name: 'Link',
      type: 'relation',
      config: { databaseId: stays.id },
      inverseName: 'Back',
    })
    const back = link.type === 'relation' ? link.config.inverseId! : ''
    const target = (
      await t.owner.ok<{ id: string }>('POST', '/pages', { spaceId: t.spaceId, parentId: stays.id, title: 'X' })
    ).id
    const row = (
      await t.owner.ok<{ id: string }>('POST', '/pages', {
        spaceId: t.spaceId,
        parentId: moves.id,
        title: 'R',
        properties: { set: { [link.id]: [target] } },
      })
    ).id
    await t.app.settle()

    await t.owner.ok('POST', `/pages/${top.id}/move`, { spaceId: other, parentId: null })
    await t.app.settle()

    const spaces = await t.app.ctx.db
      .selectFrom('pages')
      .select(['id', 'space_id'])
      .where('id', 'in', [top.id, child.id, moves.id, row])
      .execute()
    expect(spaces.every((page) => page.space_id === other)).toBe(true)

    // Files and comments follow the page: the new readers see them, the old ones do not.
    expect((await download(t.app, bReader, `/files/${fileId}/photo.png`)).statusCode).toBe(200)
    expect((await download(t.app, aOnly, `/files/${fileId}/photo.png`)).statusCode).toBe(404)
    expect((await bReader.ok<unknown[]>('GET', `/pages/${top.id}/threads`)).length).toBe(1)
    expect((await aOnly.request('GET', `/pages/${top.id}/threads`)).status).toBe(404)

    // Favourite and watch stay stored but show and notify nothing while the page is out of reach.
    expect((await aOnly.ok<TreeNode[]>('GET', '/me/favorites')).map((node) => node.id)).not.toContain(top.id)
    await t.owner.ok('POST', `/pages/${top.id}/edits`, {
      operations: [
        { op: 'append', blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'new', styles: {} }] }] },
      ],
    })
    await t.app.ctx.docs.flush()
    await t.app.settle()
    const notes = await aOnly.ok<NotificationList>('GET', '/notifications')
    expect(notes.items.map((note) => note.page?.id)).not.toContain(top.id)
    expect(JSON.stringify(notes)).not.toContain('Mover')

    // Publishing keeps its paths: they belong to the site, whose root moved along.
    const paths = await t.app.ctx.db.selectFrom('publish_paths').selectAll().where('site_id', '=', siteId).execute()
    expect(paths).toMatchObject([{ page_id: child.id, path: 'mover/child' }])

    // Relations keep their links; each reader sees only the side in reach.
    expect(await values(t.owner, moves.id, row, link.id)).toEqual([target])
    expect(await values(t.owner, stays.id, target, back)).toEqual([row])
    expect(await values(bReader, moves.id, row, link.id)).toEqual([])
    expect(await values(aOnly, stays.id, target, back)).toEqual([])

    // Back in reach, favourite and watch work again.
    await t.owner.ok('POST', `/pages/${top.id}/move`, { spaceId: t.spaceId, parentId: null })
    expect((await aOnly.ok<TreeNode[]>('GET', '/me/favorites')).map((node) => node.id)).toContain(top.id)
    expect(await values(aOnly, stays.id, target, back)).toEqual([row])
  })
})
