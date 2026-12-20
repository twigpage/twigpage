import type { Page, TreeNode } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DomainEvent } from '../../src/core/events.ts'
import type { TestUser } from '../harness.ts'
import { full, role, type TreeTest, treeTest } from './helpers.ts'

describe('rules of the page tree', () => {
  let t: TreeTest
  let editor: TestUser
  let viewer: TestUser
  const events: DomainEvent[] = []
  beforeAll(async () => {
    t = await treeTest()
    editor = await t.app.user('Editor')
    viewer = await t.app.user('Viewer')
    await t.owner.ok('PUT', `/spaces/${t.spaceId}/grants`, {
      grants: [full(t.owner.id), role(editor.id, 'edit'), role(viewer.id, 'view')],
    })
    t.app.ctx.bus.onAny((event) => void events.push(event))
  })
  afterAll(() => t.close())

  it('needs full access to move a page where other people can see it', async () => {
    const own = await t.page('Restricted parent')
    await t.owner.ok('PUT', `/pages/${own.id}/grants`, { grants: [full(t.owner.id), role(editor.id, 'edit')] })
    const page = await t.page('Mover', null, { as: editor })
    const refused = await editor.request('POST', `/pages/${page.id}/move`, { spaceId: t.spaceId, parentId: own.id })
    expect(refused.status).toBe(403)
    // Same access root: edit is enough.
    const sibling = await t.page('Sibling', null, { as: editor })
    await editor.ok('POST', `/pages/${page.id}/move`, { spaceId: t.spaceId, parentId: sibling.id })
    // A viewer may not move or create anything.
    expect(
      (await viewer.request('POST', `/pages/${page.id}/move`, { spaceId: t.spaceId, parentId: null })).status,
    ).toBe(403)
    expect((await viewer.request('POST', '/pages', { spaceId: t.spaceId, title: 'x' })).status).toBe(403)
    // A parent the person cannot see does not exist for them.
    const hidden = await t.page('Hidden')
    await t.owner.ok('PUT', `/pages/${hidden.id}/grants`, { grants: [full(t.owner.id)] })
    const intoHidden = await editor.request('POST', `/pages/${page.id}/move`, {
      spaceId: t.spaceId,
      parentId: hidden.id,
    })
    expect(intoHidden.status).toBe(404)
  })

  it('refuses to delete or move to another space a subtree with pages the person cannot edit', async () => {
    const top = await t.page('Top', null, { as: editor })
    const locked = await t.page('Locked', top.id)
    await t.owner.ok('PUT', `/pages/${locked.id}/grants`, { grants: [full(t.owner.id), role(editor.id, 'view')] })
    expect((await editor.request('DELETE', `/pages/${top.id}`)).status).toBe(403)
    const other = await t.app.space({ [editor.id]: 'full', [t.owner.id]: 'full' })
    const away = await editor.request('POST', `/pages/${top.id}/move`, { spaceId: other, parentId: null })
    expect(away.status).toBe(403)
    // Within the space the subtree may move: nothing changes for the locked page.
    const target = await t.page('Target', null, { as: editor })
    await editor.ok('POST', `/pages/${top.id}/move`, { spaceId: t.spaceId, parentId: target.id })
    await t.owner.ok('DELETE', `/pages/${top.id}`)
  })

  it('deletes for good only for administrators, full access is not enough', async () => {
    const page = await t.page('Purge', null, { as: editor })
    await editor.ok('DELETE', `/pages/${page.id}`)
    const stranger = await t.app.user('Stranger')
    for (const [user, status] of [
      [t.owner, 403],
      [editor, 403],
      [viewer, 403],
      // Who may not see the page learns nothing about it.
      [stranger, 404],
    ] as const)
      expect((await user.request('DELETE', `/pages/${page.id}/permanently`)).status).toBe(status)
    const admin = await t.app.user('Purging admin', { admin: true })
    // The administrator has no grant on the page: not readable, but deletable. A token that may only read is refused.
    const withReadToken = await t.app.http.inject({
      method: 'DELETE',
      url: `/api/v1/pages/${page.id}/permanently`,
      headers: { authorization: `Bearer ${await admin.token('read')}` },
    })
    expect(withReadToken.statusCode).toBe(403)
    expect(await t.app.ctx.db.selectFrom('pages').select('id').where('id', '=', page.id).execute()).toHaveLength(1)
    expect((await admin.request('GET', `/pages/${page.id}`)).status).toBe(404)
    await admin.ok('DELETE', `/pages/${page.id}/permanently`)
    await t.app.ctx.bus.idle()
    expect(events.some((e) => e.type === 'page.purged' && e.data.pageIds.includes(page.id))).toBe(true)
  })

  it('refuses every change through a read-only token', async () => {
    const page = await t.page('Token page')
    const token = await t.owner.token('read')
    const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: object) =>
      t.app.http.inject({
        method,
        url: `/api/v1${url}`,
        headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { payload: JSON.stringify(body) } : {}),
      })
    expect((await send('GET', `/pages/${page.id}`)).json().role).toBe('view')
    expect((await send('PATCH', `/pages/${page.id}`, { title: 'x' })).statusCode).toBe(403)
    expect((await send('POST', '/pages', { spaceId: t.spaceId, title: 'x' })).statusCode).toBe(403)
    expect((await send('DELETE', `/pages/${page.id}`)).statusCode).toBe(403)
    expect((await send('PUT', `/pages/${page.id}/grants`, { grants: [full(t.owner.id)] })).statusCode).toBe(403)
    expect((await send('PUT', `/me/favorites/${page.id}`, {})).statusCode).toBe(403)
    expect((await send('PUT', `/pages/${page.id}/watch`)).statusCode).toBe(403)
  })

  it('emits events for every change', async () => {
    events.length = 0
    const page = await t.page('Events')
    const child = await t.page('Event child', page.id)
    await t.owner.ok('PATCH', `/pages/${page.id}`, { title: 'Events 2', icon: '🔥' })
    await t.owner.ok('POST', `/pages/${child.id}/move`, { spaceId: t.spaceId, parentId: null })
    await t.owner.ok('DELETE', `/pages/${page.id}`)
    await t.owner.ok('POST', `/pages/${page.id}/restore`)
    await t.app.ctx.bus.idle()
    expect(events.map((e) => e.type)).toEqual([
      'page.created',
      'page.created',
      'page.updated',
      'page.moved',
      'page.deleted',
      'page.restored',
    ])
    expect(events[2]!.data).toMatchObject({ fields: ['title', 'icon'] })
    expect(events[3]!.data).toMatchObject({ pageId: child.id, parentId: null, oldParentId: page.id })
  })

  it('keeps rows in their database and turns them into pages when they leave it', async () => {
    const database = await t.app.ctx.transaction(t.owner.actor, async (tx) => {
      const { createPage } = await import('../../src/pages/index.ts')
      return createPage(tx, t.app.ctx, {
        spaceId: t.spaceId,
        parentId: null,
        title: 'Tasks',
        icon: null,
        kind: 'database',
      })
    })
    const row = await t.owner.ok<Page>('POST', '/pages', {
      spaceId: t.spaceId,
      parentId: database.id,
      title: 'Row',
      properties: { set: { abcd: 'x' } },
    })
    expect(row.databaseId).toBe(database.id)
    expect(t.fakes.calls).toContain(`databases.initRow ${database.id} ${row.id}`)
    expect(t.fakes.calls).toContain(`databases.changeProperties ${row.id}`)
    // Rows do not appear in the tree; the database does, without children.
    const level = await t.owner.ok<TreeNode[]>('GET', `/spaces/${t.spaceId}/tree`)
    expect(level.find((n) => n.id === database.id)).toMatchObject({ kind: 'database', hasChildren: false })
    expect(level.some((n) => n.id === row.id)).toBe(false)
    const plain = await t.page('Plain')
    const out = await t.owner.ok<Page>('POST', `/pages/${row.id}/move`, { spaceId: t.spaceId, parentId: plain.id })
    expect(out.databaseId).toBeNull()
    const stored = await t.app.ctx.db
      .selectFrom('pages')
      .select('properties')
      .where('id', '=', row.id)
      .executeTakeFirstOrThrow()
    expect(stored.properties).toEqual({ abcd: 'x' })
    const back = await t.owner.ok<Page>('POST', `/pages/${row.id}/move`, { spaceId: t.spaceId, parentId: database.id })
    expect(back.databaseId).toBe(database.id)
    const props = await t.owner.request('POST', '/pages', { spaceId: t.spaceId, title: 'x', properties: { set: {} } })
    expect(props.status).toBe(400)
    const nested = await t.owner.request('POST', `/pages/${database.id}/move`, {
      spaceId: t.spaceId,
      parentId: database.id,
    })
    expect(nested.status).toBe(400)
  })

  it('copies content and properties of a template', async () => {
    const database = await t.app.ctx.transaction(t.owner.actor, async (tx) => {
      const { createPage } = await import('../../src/pages/index.ts')
      const db = await createPage(tx, t.app.ctx, {
        spaceId: t.spaceId,
        parentId: null,
        title: 'Bugs',
        icon: null,
        kind: 'database',
      })
      const template = await createPage(tx, t.app.ctx, {
        spaceId: t.spaceId,
        parentId: db.id,
        title: 'Bug report',
        icon: '🐛',
        isTemplate: true,
        markdown: 'Steps to reproduce',
      })
      await tx.db
        .updateTable('pages')
        .set({ properties: JSON.stringify({ prio: 'high' }) })
        .where('id', '=', template.id)
        .execute()
      return { db, template }
    })
    const row = await t.owner.ok<Page>('POST', '/pages', {
      spaceId: t.spaceId,
      parentId: database.db.id,
      title: 'Crash',
      templateId: database.template.id,
    })
    expect(row.icon).toBe('🐛')
    expect(t.fakes.text(row.id)).toBe('Steps to reproduce')
    const stored = await t.app.ctx.db
      .selectFrom('pages')
      .select('properties')
      .where('id', '=', row.id)
      .executeTakeFirstOrThrow()
    expect(stored.properties).toEqual({ prio: 'high' })
    const both = await t.owner.request('POST', '/pages', {
      spaceId: t.spaceId,
      title: 'x',
      templateId: database.template.id,
      markdown: 'y',
    })
    expect(both.status).toBe(400)
  })

  it('duplicates only what the person sees and keeps own grants on the copies', async () => {
    const top = await t.page('Dup top', null, { as: editor })
    const secret = await t.page('Dup secret', top.id)
    await t.owner.ok('PUT', `/pages/${secret.id}/grants`, { grants: [full(t.owner.id)] })
    const shared = await t.page('Dup shared', top.id)
    await t.owner.ok('PUT', `/pages/${shared.id}/grants`, { grants: [full(t.owner.id), role(editor.id, 'view')] })
    const copy = await editor.ok<Page>('POST', `/pages/${top.id}/duplicate`, { withChildren: true })
    expect(await t.level(t.owner, copy.id)).toEqual(['Dup shared'])
    const [sharedCopy] = await t.owner.ok<TreeNode[]>('GET', `/spaces/${t.spaceId}/tree?parentId=${copy.id}`)
    expect(sharedCopy).toMatchObject({ restricted: true, role: 'full' })
    const access = await editor.ok<Page>('GET', `/pages/${sharedCopy!.id}`)
    expect(access.role).toBe('view')
    expect((await viewer.request('GET', `/pages/${sharedCopy!.id}`)).status).toBe(404)
    expect((await viewer.request('POST', `/pages/${top.id}/duplicate`, {})).status).toBe(403)
  })

  it('verifies pages, and the daily job reminds the owner a week before and at the expiry', async () => {
    const { remindVerifications } = await import('../../src/notifications/producers.ts')
    const page = await t.page('Verified')
    expect(
      (
        await viewer.request('PUT', `/pages/${page.id}/verification`, {
          ownerId: viewer.id,
          verified: true,
          expiresInDays: 30,
        })
      ).status,
    ).toBe(403)
    const outsider = await t.app.user('Verify outsider')
    const wrongOwner = await t.owner.request('PUT', `/pages/${page.id}/verification`, {
      ownerId: outsider.id,
      verified: true,
      expiresInDays: 30,
    })
    expect(wrongOwner.status).toBe(400)
    const verification = await editor.ok('PUT', `/pages/${page.id}/verification`, {
      ownerId: viewer.id,
      verified: true,
      expiresInDays: 10,
    })
    expect(verification).toMatchObject({ state: 'verified', owner: { id: viewer.id }, verifiedBy: { id: editor.id } })
    const day = 86_400_000
    t.fakes.notified.length = 0
    const remindAt = async (days: number) => {
      await remindVerifications(t.app.ctx, new Date(Date.now() + days * day))
      return t.fakes.notified.length
    }
    // Ten days to go: a first reminder seven days before the expiry, a second at the expiry, each once.
    expect(await remindAt(1)).toBe(0)
    expect(await remindAt(4)).toBe(1)
    expect(await remindAt(5)).toBe(1)
    expect(await remindAt(11)).toBe(2)
    expect(await remindAt(12)).toBe(2)
    // Verifying again clears the reminder. A run that comes only after the expiry sends no late early warning.
    await editor.ok('PUT', `/pages/${page.id}/verification`, { ownerId: viewer.id, verified: true, expiresInDays: 10 })
    expect(await remindAt(11)).toBe(3)
    expect(t.fakes.notified.map((n) => [n.kind, n.userIds, n.pageId])).toEqual(
      Array(3).fill(['verification_due', [viewer.id], page.id]),
    )
    await t.app.ctx.db
      .updateTable('verifications')
      .set({ expires_at: new Date(Date.now() - day) })
      .where('page_id', '=', page.id)
      .execute()
    expect((await t.owner.ok<Page>('GET', `/pages/${page.id}`)).verification?.state).toBe('expired')
    await t.owner.ok('DELETE', `/pages/${page.id}/verification`)
    expect((await t.owner.ok<Page>('GET', `/pages/${page.id}`)).verification).toBeNull()
  })

  it('keeps favorites in order, watches and recent pages per person', async () => {
    const pages = [await t.page('Fav 1'), await t.page('Fav 2'), await t.page('Fav 3')]
    for (const page of pages) await viewer.ok('PUT', `/me/favorites/${page.id}`, {})
    await viewer.ok('PUT', `/me/favorites/${pages[2]!.id}`, { after: null })
    await viewer.ok('PUT', `/me/favorites/${pages[0]!.id}`, { before: pages[1]!.id })
    const favorites = await viewer.ok<TreeNode[]>('GET', '/me/favorites')
    expect(favorites.map((f) => f.title)).toEqual(['Fav 3', 'Fav 1', 'Fav 2'])
    await viewer.ok('DELETE', `/me/favorites/${pages[1]!.id}`)
    // A favorite that becomes hidden disappears from the list.
    await t.owner.ok('PUT', `/pages/${pages[2]!.id}/grants`, { grants: [full(t.owner.id)] })
    expect((await viewer.ok<TreeNode[]>('GET', '/me/favorites')).map((f) => f.title)).toEqual(['Fav 1'])
    expect((await viewer.request('PUT', `/me/favorites/${pages[2]!.id}`, {})).status).toBe(404)

    await viewer.ok('PUT', `/pages/${pages[0]!.id}/watch`)
    expect((await viewer.ok<Page>('GET', `/pages/${pages[0]!.id}`)).watching).toBe(true)
    await viewer.ok('DELETE', `/pages/${pages[0]!.id}/watch`)
    expect((await viewer.ok<Page>('GET', `/pages/${pages[0]!.id}`)).watching).toBe(false)

    await viewer.ok('POST', `/pages/${pages[1]!.id}/visit`)
    await viewer.ok('POST', `/pages/${pages[0]!.id}/visit`)
    const recent = await viewer.ok<{ id: string }[]>('GET', '/me/recent')
    expect(recent.map((r) => r.id)).toEqual([pages[0]!.id, pages[1]!.id])
    expect((await viewer.request('POST', `/pages/${pages[2]!.id}/visit`)).status).toBe(404)
  })
})
