import type { Notification, NotificationList } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Actor, systemActor } from '../../src/core/actor.ts'
import { newId } from '../../src/core/ids.ts'
import type { DatabaseService } from '../../src/core/services.ts'
import { unavailable } from '../../src/core/unavailable.ts'
import { remindVerifications } from '../../src/notifications/index.ts'
import { addKnownMentions, contentMentions } from '../../src/notifications/mentions.ts'
import { createPage, FakeDocs, paragraph, setGrants, userMention } from '../files/support.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

describe('notifications', () => {
  let app: TestApp
  let alice: TestUser
  let bob: TestUser
  let carol: TestUser
  let spaceId: string
  const docs = new FakeDocs()
  const changed: string[][] = []
  const databases = unavailable<DatabaseService>('databases', {
    properties: async (databaseId: string) =>
      [
        { database_id: databaseId, id: 'owner', name: 'Owner', type: 'person' },
        { database_id: databaseId, id: 'status', name: 'Status', type: 'select' },
      ] as never,
  })

  beforeAll(async () => {
    app = await createTestApp({ services: { docs: docs.service(), databases } })
    alice = await app.user('Alice')
    bob = await app.user('Bob')
    carol = await app.user('Carol')
    spaceId = await app.space({ [alice.id]: 'full', [bob.id]: 'edit', [carol.id]: 'view' })
    app.ctx.bus.on('notifications.changed', (event) => void changed.push(event.data.userIds))
  })
  afterAll(() => app.close())

  const list = async (user: TestUser, query = '') => user.ok<NotificationList>('GET', `/notifications${query}`)
  const as = (user: TestUser): Actor => user.actor
  const emit = async (actor: Actor, run: Parameters<TestApp['ctx']['transaction']>[1]) => {
    await app.ctx.transaction(actor, run)
    await app.settle()
  }
  const created = (pageId: string) =>
    emit(systemActor(), (tx) => tx.emit('page.created', { pageId, spaceId, parentId: null, databaseId: null }))
  const saved = (pageId: string, actor: Actor) =>
    emit(actor, (tx) => tx.emit('page.content_changed', { pageId, spaceId, revision: 1 }))

  it('notifies with the actor left out, and only people who may see the page', async () => {
    const pageId = await createPage(app, spaceId, { title: 'Roadmap' })
    const disabled = await app.user('Disabled')
    await setGrants(app, spaceId, { [alice.id]: 'full', [bob.id]: 'edit', [carol.id]: 'view', [disabled.id]: 'view' })
    await app.ctx.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', disabled.id).execute()
    const stranger = await app.user('Stranger')
    changed.length = 0
    await app.ctx.transaction(as(alice), (tx) =>
      app.ctx.notifications.notify(tx, {
        kind: 'mention',
        userIds: [alice.id, bob.id, carol.id, disabled.id, stranger.id, 'not-an-id'],
        pageId,
        excerpt: 'Hello',
        dedupeKey: 'test:1',
      }),
    )
    await app.ctx.bus.idle()
    expect(changed).toEqual([[bob.id, carol.id].sort()].map((ids) => expect.arrayContaining(ids)))
    const rows = await app.ctx.db.selectFrom('notifications').select('user_id').execute()
    expect(rows.map((r) => r.user_id).sort()).toEqual([bob.id, carol.id].sort())
    const bobs = await list(bob)
    expect(bobs).toMatchObject({
      unread: 1,
      nextCursor: null,
      items: [
        {
          kind: 'mention',
          page: { id: pageId, title: 'Roadmap', icon: null },
          excerpt: 'Hello',
          author: { user: { id: alice.id, name: 'Alice' }, agent: false },
          readAt: null,
        },
      ],
    })
    // The same key arrives only once.
    await app.ctx.transaction(as(alice), (tx) =>
      app.ctx.notifications.notify(tx, { kind: 'mention', userIds: [bob.id], pageId, dedupeKey: 'test:1' }),
    )
    expect((await list(bob)).items).toHaveLength(1)
  })

  it('pages through notifications, counts unread ones and marks them read', async () => {
    const pageId = await createPage(app, spaceId)
    for (let i = 0; i < 7; i++)
      await app.ctx.transaction(as(alice), (tx) =>
        app.ctx.notifications.notify(tx, { kind: 'comment', userIds: [carol.id], pageId, excerpt: `n${i}` }),
      )
    const first = await list(carol, '?limit=3')
    expect(first.items.map((n: Notification) => n.excerpt)).toEqual(['n6', 'n5', 'n4'])
    expect(first.unread).toBe(8)
    const second = await list(carol, `?limit=3&cursor=${first.nextCursor}`)
    expect(second.items.map((n: Notification) => n.excerpt)).toEqual(['n3', 'n2', 'n1'])
    const third = await list(carol, `?limit=3&cursor=${second.nextCursor}`)
    expect(third.items).toHaveLength(2)
    expect(third.nextCursor).toBeNull()
    expect((await carol.request('GET', '/notifications?cursor=garbage')).status).toBe(400)

    // Marking somebody else's notification does nothing.
    await bob.ok('POST', '/notifications/read', { ids: [first.items[0]!.id] })
    expect((await list(carol)).unread).toBe(8)
    await carol.ok('POST', '/notifications/read', { ids: [first.items[0]!.id, first.items[1]!.id] })
    const after = await list(carol, '?unread=true')
    expect(after.unread).toBe(6)
    expect(after.items.map((n: Notification) => n.excerpt)).not.toContain('n6')
    expect((await carol.request('POST', '/notifications/read', {})).status).toBe(400)
    const token = await carol.token('read')
    const byToken = await app.http.inject({
      method: 'POST',
      url: '/api/v1/notifications/read',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ all: true }),
    })
    expect(byToken.statusCode).toBe(403)
    changed.length = 0
    await carol.ok('POST', '/notifications/read', { all: true })
    await app.ctx.bus.idle()
    expect(changed).toEqual([[carol.id]])
    expect((await list(carol)).unread).toBe(0)
  })

  it('hides notifications about pages that became hidden or went to the trash', async () => {
    const secret = await createPage(app, spaceId, { grants: { [alice.id]: 'full', [carol.id]: 'view' } })
    const trashed = await createPage(app, spaceId)
    await app.ctx.transaction(as(alice), async (tx) => {
      await app.ctx.notifications.notify(tx, {
        kind: 'mention',
        userIds: [carol.id],
        pageId: secret,
        excerpt: 'secret',
      })
      await app.ctx.notifications.notify(tx, { kind: 'mention', userIds: [carol.id], pageId: trashed, excerpt: 'bin' })
    })
    const before = await list(carol)
    expect(
      before.items
        .map((n: Notification) => n.excerpt)
        .slice(0, 2)
        .sort(),
    ).toEqual(['bin', 'secret'])
    await setGrants(app, secret, { [alice.id]: 'full' })
    await app.ctx.db.updateTable('pages').set({ deleted_at: new Date() }).where('id', '=', trashed).execute()
    const after = await list(carol)
    expect(after.items.map((n: Notification) => n.excerpt)).not.toContain('secret')
    expect(after.items.map((n: Notification) => n.excerpt)).not.toContain('bin')
    expect(after.unread).toBe(before.unread - 2)
    // Nothing new reaches anybody about a page in the trash.
    await app.ctx.transaction(as(alice), (tx) =>
      app.ctx.notifications.notify(tx, { kind: 'mention', userIds: [bob.id], pageId: trashed }),
    )
    expect(
      await app.ctx.db
        .selectFrom('notifications')
        .where('page_id', '=', trashed)
        .where('user_id', '=', bob.id)
        .selectAll()
        .execute(),
    ).toHaveLength(0)
  })

  it('announces new mentions in page content once, but not those of copies and imports', async () => {
    const pageId = await createPage(app, spaceId, { title: 'Notes' })
    const intro = paragraph('Ask ', [userMention(bob.id)])
    docs.blocks.set(pageId, [intro])
    // As at creation (a copy, a template, an import), see `edges.test.ts` for the real thing.
    await app.ctx.transaction(as(alice), (tx) => addKnownMentions(tx, pageId, contentMentions([intro])))
    await saved(pageId, as(alice))
    expect((await list(bob)).items.filter((n: Notification) => n.page?.id === pageId)).toHaveLength(0)

    const task = paragraph('Please review, ', [
      userMention(carol.id),
      { type: 'text', text: ' and ', styles: {} },
      userMention(bob.id),
    ])
    docs.blocks.set(pageId, [intro, task])
    await saved(pageId, as(alice))
    await saved(pageId, as(alice))
    const forCarol = (await list(carol)).items.filter((n: Notification) => n.page?.id === pageId)
    expect(forCarol).toMatchObject([
      {
        kind: 'mention',
        blockId: task.id,
        excerpt: 'Please review, @Carol and @Bob',
        author: { user: { id: alice.id } },
      },
    ])
    expect(
      (await list(bob)).items.filter((n: Notification) => n.page?.id === pageId && n.kind === 'mention'),
    ).toHaveLength(1)

    // A mention by somebody who mentions themselves is no news.
    const self = paragraph('Me: ', [userMention(alice.id)])
    docs.blocks.set(pageId, [intro, task, self])
    await saved(pageId, as(alice))
    expect((await list(alice)).items.filter((n: Notification) => n.page?.id === pageId)).toHaveLength(0)

    // An import updates content as the system: what it brings is not announced.
    const imported = await createPage(app, spaceId, { sourceSystem: 'archive' })
    docs.blocks.set(imported, [])
    await created(imported)
    docs.blocks.set(imported, [paragraph('Owner: ', [userMention(carol.id)])])
    await saved(imported, systemActor())
    expect((await list(carol)).items.filter((n: Notification) => n.page?.id === imported)).toHaveLength(0)
  })

  it('tells watchers about changes of others, at most once unread per page', async () => {
    const pageId = await createPage(app, spaceId, { title: 'Watched' })
    docs.blocks.set(pageId, [paragraph('x')])
    await created(pageId)
    await app.ctx.db
      .insertInto('watches')
      .values([
        { user_id: carol.id, page_id: pageId },
        { user_id: bob.id, page_id: pageId },
      ])
      .execute()
    // Bob has just edited the page himself: he knows about the change.
    await app.ctx.db
      .insertInto('page_pending_authors')
      .values({ page_id: pageId, user_id: bob.id, agent: false })
      .execute()
    await saved(pageId, as(alice))
    await saved(pageId, as(alice))
    const changes = () =>
      list(carol).then((l) => l.items.filter((n: Notification) => n.page?.id === pageId && n.kind === 'page_changed'))
    expect(await changes()).toHaveLength(1)
    expect((await list(bob)).items.filter((n: Notification) => n.page?.id === pageId)).toHaveLength(0)
    await carol.ok('POST', '/notifications/read', { ids: (await changes()).map((n: Notification) => n.id) })
    await saved(pageId, as(alice))
    const after = await changes()
    expect(after).toHaveLength(2)
    expect(after.filter((n: Notification) => n.readAt === null)).toHaveLength(1)
  })

  it('tells people when they are assigned through a person property', async () => {
    const database = await createPage(app, spaceId)
    const row = await createPage(app, spaceId, { parentId: database })
    const logId = newId()
    await app.ctx.transaction(as(alice), async (tx) => {
      await tx.db
        .insertInto('property_log')
        .values([
          {
            id: logId,
            page_id: row,
            field: 'owner',
            field_name: 'Owner',
            actor_id: alice.id,
            old_value: JSON.stringify([carol.id]),
            new_value: JSON.stringify([carol.id, bob.id]),
          },
          {
            id: newId(),
            page_id: row,
            field: 'status',
            field_name: 'Status',
            actor_id: alice.id,
            old_value: null,
            new_value: JSON.stringify(carol.id),
          },
        ])
        .execute()
      await tx.emit('properties.changed', { pageId: row, databaseId: database, fields: ['owner', 'status'] })
    })
    await app.settle()
    // The event may be handled twice after a crash; the result stays the same.
    await app.ctx.jobs.enqueue('notifications.events', {})
    await app.settle()
    const forBob = (await list(bob)).items.filter((n: Notification) => n.page?.id === row)
    expect(forBob).toMatchObject([{ kind: 'assigned', excerpt: 'Owner', author: { user: { id: alice.id } } }])
    expect((await list(carol)).items.filter((n: Notification) => n.page?.id === row)).toHaveLength(0)
  })

  it('names the property of an assignment only to people who see the database', async () => {
    const database = await createPage(app, spaceId, { grants: { [alice.id]: 'full', [carol.id]: 'view' } })
    const grants = { [alice.id]: 'full', [bob.id]: 'edit', [carol.id]: 'view' } as const
    const row = await createPage(app, spaceId, { parentId: database, row: true, grants })
    await app.ctx.transaction(as(alice), (tx) =>
      app.ctx.notifications.notify(tx, {
        kind: 'assigned',
        userIds: [bob.id, carol.id],
        pageId: row,
        excerpt: 'Salary review',
      }),
    )
    const about = async (user: TestUser) => (await list(user)).items.find((n: Notification) => n.page?.id === row)
    expect(await about(carol)).toMatchObject({ kind: 'assigned', excerpt: 'Salary review' })
    expect(await about(bob)).toMatchObject({ kind: 'assigned', excerpt: '' })
  })

  it('reminds owners of expired verifications once per expiry', async () => {
    const pageId = await createPage(app, spaceId, { title: 'Policy' })
    await app.ctx.db
      .insertInto('verifications')
      .values({
        page_id: pageId,
        owner_id: carol.id,
        verified_at: new Date(Date.now() - 100_000),
        expires_at: new Date(Date.now() - 1000),
      })
      .execute()
    await remindVerifications(app.ctx)
    await remindVerifications(app.ctx)
    const reminders = (await list(carol)).items.filter((n: Notification) => n.page?.id === pageId)
    expect(reminders).toMatchObject([{ kind: 'verification_due', excerpt: 'Policy', author: { user: null } }])
  })

  it('reminds owners a week before the expiry and at the expiry, each once', async () => {
    const pageId = await createPage(app, spaceId, { title: 'Soon' })
    const day = 86_400_000
    const expires = new Date(Date.now() + 5 * day)
    await app.ctx.db
      .insertInto('verifications')
      .values({ page_id: pageId, owner_id: carol.id, verified_at: new Date(), expires_at: expires })
      .execute()
    const count = async () => (await list(carol)).items.filter((n: Notification) => n.page?.id === pageId).length
    await remindVerifications(app.ctx)
    await remindVerifications(app.ctx)
    expect(await count()).toBe(1)
    await remindVerifications(app.ctx, new Date(expires.getTime() + 1000))
    await remindVerifications(app.ctx, new Date(expires.getTime() + day))
    expect(await count()).toBe(2)
  })

  it('tells every administrator once that publishing fails, until it works again', async () => {
    const [one, two] = [await app.user('First Admin', { admin: true }), await app.user('Second Admin', { admin: true })]
    const gone = await app.user('Former Admin', { admin: true })
    await app.ctx.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', gone.id).execute()
    const root = await createPage(app, spaceId, { title: 'Handbook' })
    const siteId = newId()
    await app.ctx.db
      .insertInto('publish_sites')
      .values({ id: siteId, root_page_id: root, name: 'Docs', config: '{}', created_by: bob.id })
      .execute()
    const finished = async (run: {
      status: 'succeeded' | 'failed'
      error?: string
      pages?: number
      warnings?: string
    }) => {
      const runId = newId()
      await app.ctx.db
        .insertInto('publish_runs')
        .values({ id: runId, site_id: siteId, created_at: new Date(), ...run })
        .execute()
      await emit(systemActor(), (tx) =>
        tx.emit('publish.finished', { siteId, runId, succeeded: run.status === 'succeeded' }),
      )
    }
    const told = async (user: TestUser) =>
      (await list(user)).items
        .filter((n: Notification) => n.kind.startsWith('publish_'))
        .map(({ kind, excerpt, page }) => ({ kind, excerpt, page }))
        .reverse()
    const failed = { status: 'failed', error: 'Upload refused' } as const
    const worked = { status: 'succeeded', pages: 3 } as const
    for (const run of [worked, failed, failed]) await finished(run)
    const first = { kind: 'publish_failed', excerpt: 'Docs: Upload refused', page: null }
    expect(await told(one)).toEqual([first])
    expect(await told(two)).toEqual([first])
    for (const run of [worked, failed]) await finished(run)
    expect(await told(one)).toEqual([first, first])
    for (let i = 0; i < 2; i++)
      await finished({ status: 'succeeded', pages: 0, warnings: JSON.stringify(['The start page is gone.']) })
    const emptied = { kind: 'publish_emptied', excerpt: 'Docs: The start page is gone.', page: null }
    expect(await told(one)).toEqual([first, first, emptied])
    // The site's name tells about pages, so people who are no administrators do not hear of it.
    expect(await told(bob)).toEqual([])
    const left = await app.ctx.db.selectFrom('notifications').select('id').where('user_id', '=', gone.id).execute()
    expect(left).toEqual([])
  })

  it('skips an event whose document cannot be read and goes on with the next', async () => {
    const broken = await createPage(app, spaceId)
    const fine = await createPage(app, spaceId)
    docs.broken.add(broken)
    docs.blocks.set(fine, [])
    await created(fine)
    docs.blocks.set(fine, [paragraph('Hi ', [userMention(carol.id)])])
    await app.ctx.transaction(as(alice), async (tx) => {
      await tx.emit('page.content_changed', { pageId: broken, spaceId, revision: 1 })
      await tx.emit('page.content_changed', { pageId: fine, spaceId, revision: 1 })
    })
    await app.settle()
    docs.broken.delete(broken)
    expect((await list(carol)).items.filter((n: Notification) => n.page?.id === fine)).toHaveLength(1)
  })
})
