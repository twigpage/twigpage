import type { ClientEvent, Grant } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { systemActor } from '../../src/core/actor.ts'
import type { DomainEvents, EventType } from '../../src/core/events.ts'
import { newId } from '../../src/core/ids.ts'
import { setPageGrants, setSpaceGrants } from '../../src/permissions/index.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

interface Stream {
  status: number
  events: ClientEvent[]
  raw: string
  ended(): boolean
  /** Waits until the predicate holds; fails after `ms`. */
  until(predicate: () => boolean, ms?: number): Promise<void>
  close(): void
}

async function open(app: TestApp, headers: Record<string, string>, query = ''): Promise<Stream> {
  const controller = new AbortController()
  const response = await fetch(`${app.url}/api/v1/events${query}`, { headers, signal: controller.signal })
  const stream: Stream = {
    status: response.status,
    events: [],
    raw: '',
    ended: () => done,
    async until(predicate, ms = 3000) {
      const start = Date.now()
      while (!predicate()) {
        if (Date.now() - start > ms) throw new Error(`Timed out; received ${JSON.stringify(stream.events)}`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    },
    close: () => controller.abort(),
  }
  let done = false
  if (response.status !== 200 || !response.body) {
    done = true
    await response.body?.cancel()
    return stream
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  void (async () => {
    try {
      for (;;) {
        const { value, done: finished } = await reader.read()
        if (finished) break
        stream.raw += value
        buffer += value
        let end = buffer.indexOf('\n\n')
        while (end >= 0) {
          const block = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          for (const line of block.split('\n'))
            if (line.startsWith('data: ')) stream.events.push(JSON.parse(line.slice(6)) as ClientEvent)
          end = buffer.indexOf('\n\n')
        }
      }
    } catch {
      // Aborted by the test.
    } finally {
      done = true
    }
  })()
  return stream
}

describe('live events', () => {
  let app: TestApp
  let ada: TestUser
  let ben: TestUser
  const streams: Stream[] = []

  const stream = async (user: TestUser, query = '') => {
    const s = await open(app, { cookie: user.cookie }, query)
    streams.push(s)
    return s
  }
  const emit = <T extends EventType>(type: T, data: DomainEvents[T]) =>
    app.ctx.transaction(systemActor(), (tx) => tx.emit(type, data))
  const page = async (spaceId: string, parentId: string | null = null) => {
    const id = newId()
    await app.ctx.db
      .insertInto('pages')
      .values({ id, space_id: spaceId, parent_id: parentId, position: `a${id}`, title: 'Page', access_root: spaceId })
      .execute()
    if (parentId) {
      const parent = await app.ctx.db
        .selectFrom('pages')
        .select('access_root')
        .where('id', '=', parentId)
        .executeTakeFirstOrThrow()
      await app.ctx.db.updateTable('pages').set({ access_root: parent.access_root }).where('id', '=', id).execute()
    }
    return id
  }
  /** Sends an event both may see, so that everything before it has arrived when it is there. */
  const barrier = async (...listeners: Stream[]) => {
    const before = listeners.map((s) => s.events.length)
    await emit('notifications.changed', { userIds: [ada.id, ben.id] })
    await Promise.all(
      listeners.map((s, i) => s.until(() => s.events.slice(before[i]).some((e) => e.type === 'notifications.changed'))),
    )
  }
  const updated = (pageId: string, spaceId: string) =>
    emit('page.updated', { pageId, spaceId, parentId: null, fields: ['title'] })
  const has = (s: Stream, type: string, pageId?: string) =>
    s.events.some((e) => e.type === type && (pageId === undefined || ('pageId' in e && e.pageId === pageId)))

  beforeAll(async () => {
    app = await createTestApp({ listen: true })
    ada = await app.user('Ada')
    ben = await app.user('Ben')
  })
  afterAll(async () => {
    for (const s of streams) s.close()
    await app?.close()
  })

  it('needs a sign-in', async () => {
    expect((await open(app, {})).status).toBe(401)
  })

  it('sends page events only to people who may see the page', async () => {
    const space = await app.space({ [ada.id]: 'view' })
    const pageId = await page(space)
    const [a, b] = [await stream(ada), await stream(ben)]
    await updated(pageId, space)
    await a.until(() => has(a, 'page.updated', pageId))
    await barrier(a, b)
    expect(has(b, 'page.updated', pageId)).toBe(false)
    expect(a.events.find((e) => e.type === 'page.updated')).toEqual({
      type: 'page.updated',
      pageId,
      spaceId: space,
      parentId: null,
    })
  })

  it('begins with what happened while the client was loading, for this stream and by its rights now', async () => {
    const space = await app.space({ [ada.id]: 'view' })
    const shared = await app.space({ [ada.id]: 'view', [ben.id]: 'view' })
    const [long, seen, secret, withdrawn] = [
      await page(shared),
      await page(shared),
      await page(space),
      await page(shared),
    ]
    const pause = () => new Promise((resolve) => setTimeout(resolve, 400))
    const witness = await stream(ada)
    await updated(long, shared)
    await witness.until(() => has(witness, 'page.updated', long))
    witness.close()
    await pause()
    const asked = performance.now()
    const since = () => `?since=${Math.round(performance.now() - asked)}`
    await pause()
    // Nobody is connected while these happen.
    for (const [id, where] of [
      [seen, shared],
      [secret, space],
      [withdrawn, shared],
    ] as const)
      await updated(id, where)
    const grants: Grant[] = [{ subject: { kind: 'user', id: ada.id }, role: 'full' }]
    await app.ctx.transaction(systemActor(), (tx) => setPageGrants(tx, withdrawn, grants))
    await pause()
    const earlier = await stream(ada)
    const [a, b, plain] = [await stream(ada, since()), await stream(ben, since()), await stream(ben)]
    await a.until(() => has(a, 'page.updated', withdrawn))
    await b.until(() => has(b, 'page.updated', seen))
    await barrier(a, b, plain, earlier)
    expect(has(a, 'page.updated', secret)).toBe(true)
    for (const id of [secret, withdrawn, long]) expect(has(b, 'page.updated', id)).toBe(false)
    expect(has(a, 'page.updated', long)).toBe(false)
    for (const s of [plain, earlier]) expect(has(s, 'page.updated')).toBe(false)
    expect(has(a, 'events.missed') || has(b, 'events.missed')).toBe(false)
  })

  it('says so when it no longer knows what happened', async () => {
    const before = await stream(ada, '?since=86400000')
    await before.until(() => has(before, 'events.missed'))
    const space = await app.space({ [ada.id]: 'view' })
    const pageId = await page(space)
    await app.ctx.transaction(systemActor(), (tx) =>
      tx.emitMany(
        'page.updated',
        Array.from({ length: 600 }, () => ({ pageId, spaceId: space, parentId: null, fields: ['title'] })),
      ),
    )
    await before.until(() => has(before, 'page.updated', pageId))
    const s = await stream(ada, '?since=5000')
    await s.until(() => has(s, 'events.missed'))
    expect(s.events).toEqual([{ type: 'events.missed' }])
    expect((await open(app, { cookie: ada.cookie }, '?since=-1')).status).toBe(400)
    expect((await open(app, { cookie: ada.cookie }, '?since=soon')).status).toBe(400)
  })

  it('stops sending as soon as access is withdrawn, and says that access changed', async () => {
    const space = await app.space({ [ada.id]: 'edit', [ben.id]: 'full' })
    const pageId = await page(space)
    const [a, b] = [await stream(ada), await stream(ben)]
    await updated(pageId, space)
    await a.until(() => has(a, 'page.updated', pageId))
    await app.ctx.transaction(systemActor(), (tx) =>
      setSpaceGrants(tx, space, [{ subject: { kind: 'user', id: ben.id }, role: 'full' }]),
    )
    await a.until(() => has(a, 'access.changed'))
    const count = a.events.length
    await emit('comment.created', { pageId, threadId: newId(), commentId: newId() })
    await b.until(() => has(b, 'comments.changed', pageId))
    await barrier(a, b)
    expect(a.events.slice(count).some((e) => e.type === 'comments.changed')).toBe(false)
  })

  it('follows pages with their own grants', async () => {
    const space = await app.space({ [ada.id]: 'full', [ben.id]: 'view' })
    const secret = await page(space)
    const child = await page(space, secret)
    const grants: Grant[] = [{ subject: { kind: 'user', id: ada.id }, role: 'full' }]
    await app.ctx.transaction(systemActor(), (tx) => setPageGrants(tx, secret, grants))
    const [a, b] = [await stream(ada), await stream(ben)]
    await emit('properties.changed', { pageId: child, databaseId: secret, fields: ['x'] })
    await a.until(() => has(a, 'properties.changed', child))
    await barrier(a, b)
    expect(has(b, 'properties.changed')).toBe(false)
  })

  it('tells people who lose a moved page only that access changed', async () => {
    const open1 = await app.space({ [ada.id]: 'view', [ben.id]: 'full' })
    const closed = await app.space({ [ben.id]: 'full' })
    const pageId = await page(open1)
    const [a, b] = [await stream(ada), await stream(ben)]
    await app.ctx.db
      .updateTable('pages')
      .set({ space_id: closed, access_root: closed })
      .where('id', '=', pageId)
      .execute()
    await emit('page.moved', { pageId, spaceId: closed, parentId: null, oldSpaceId: open1, oldParentId: null })
    await b.until(() => has(b, 'page.moved', pageId))
    await a.until(() => has(a, 'access.changed'))
    await barrier(a, b)
    expect(has(a, 'page.moved')).toBe(false)
    expect(a.raw).not.toContain(pageId)
  })

  it('sends deletions to those who could see the page and nothing about purged pages', async () => {
    const space = await app.space({ [ada.id]: 'view' })
    const trashed = await page(space)
    const purged = await page(space)
    const a = await stream(ada)
    await app.ctx.db.updateTable('pages').set({ deleted_at: new Date() }).where('id', '=', trashed).execute()
    await emit('page.deleted', { pageId: trashed, spaceId: space, parentId: null, pageIds: [trashed] })
    await a.until(() => has(a, 'page.deleted', trashed))
    await app.ctx.db.deleteFrom('pages').where('id', '=', purged).execute()
    await emit('page.purged', { pageIds: [purged] })
    await updated(purged, space)
    await barrier(a)
    expect(a.raw).not.toContain(purged)
  })

  it('tells people with a single page of a space about changes of the space', async () => {
    const space = await app.space({ [ada.id]: 'full' })
    const shared = await page(space)
    await app.ctx.transaction(systemActor(), (tx) =>
      setPageGrants(tx, shared, [
        { subject: { kind: 'user', id: ada.id }, role: 'full' },
        { subject: { kind: 'user', id: ben.id }, role: 'view' },
      ]),
    )
    const b = await stream(ben)
    await emit('space.changed', { spaceId: space })
    await b.until(() => has(b, 'space.changed'))
  })

  it('tells open clients that a deleted space is back, and those without access nothing about it', async () => {
    const admin = await app.user('Administrator', { admin: true })
    const space = await app.space({ [ada.id]: 'full' }, 'Comes back')
    await page(space)
    await ada.ok('DELETE', `/spaces/${space}?confirm=Comes%20back`)
    const [a, b] = [await stream(ada), await stream(ben)]
    await admin.ok('POST', `/admin/deleted-spaces/${space}/restore`)
    await a.until(() => has(a, 'space.changed') && has(a, 'access.changed'))
    expect(a.events).toContainEqual({ type: 'space.changed', spaceId: space })
    await barrier(a, b)
    expect(has(b, 'space.changed')).toBe(false)
    expect(b.raw).not.toContain(space)
  })

  it('works with tokens and limits the streams per person', async () => {
    const carl = await app.user('Carl')
    const token = await carl.token('read')
    const first = await open(app, { authorization: `Bearer ${token}` })
    streams.push(first)
    expect(first.status).toBe(200)
    const opened: Stream[] = [first]
    for (let i = 1; i < 20; i++) opened.push(await open(app, { cookie: carl.cookie }))
    streams.push(...opened)
    expect(opened.every((s) => s.status === 200)).toBe(true)
    const refused = await open(app, { cookie: carl.cookie })
    expect(refused.status).toBe(429)
    // Closing one makes room again.
    opened[1]!.close()
    await new Promise((resolve) => setTimeout(resolve, 100))
    const again = await open(app, { cookie: carl.cookie })
    streams.push(again)
    expect(again.status).toBe(200)
  })

  it('ends the stream at sign-out and when the account is disabled', async () => {
    const dora = await app.user('Dora')
    const eli = await app.user('Eli')
    const admin = await app.user('Admin', { admin: true })
    const [d, e] = [await stream(dora), await stream(eli)]
    await dora.ok('POST', '/auth/logout')
    await d.until(() => d.ended())
    await admin.ok('PATCH', `/admin/users/${eli.id}`, { disabled: true })
    await e.until(() => e.ended())
    expect((await open(app, { cookie: eli.cookie })).status).toBe(401)
  })

  it('ends streams whose session expired when they are checked again', async () => {
    const fay = await app.user('Fay')
    const f = await stream(fay)
    await app.ctx.db
      .updateTable('sessions')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where('user_id', '=', fay.id)
      .execute()
    // Any change of access for the person makes the server check the stream at once.
    await emit('access.changed', { targetIds: [], userIds: [fay.id] })
    await f.until(() => f.ended())
  })

  it('announces an import with a few messages, and nothing to people without access', async () => {
    const eva = await app.user('Eva')
    const space = await app.space({ [ada.id]: 'view', [eva.id]: 'edit' })
    const database = await eva.ok('POST', '/databases', {
      spaceId: space,
      parentId: null,
      title: 'Tasks',
      properties: [{ name: 'Amount', type: 'number', config: {} }],
    })
    const load = async (rows: number) => {
      const reply = await app.http.inject({
        method: 'POST',
        url: `/api/v1/databases/${database.id}/import`,
        headers: { cookie: eva.cookie, 'x-csrf-token': eva.csrfToken, 'content-type': 'text/csv' },
        payload: ['Title,Amount', ...Array.from({ length: rows }, (_, i) => `Row ${i},${i}`)].join('\n'),
      })
      expect(reply.statusCode).toBe(200)
      return (reply.json() as { rows: { pageId: string }[] }).rows.map((row) => row.pageId)
    }
    const [a, b] = [await stream(ada), await stream(ben)]
    const few = await load(3)
    await barrier(a, b)
    // Single rows are announced as always.
    expect(few.every((id) => has(a, 'page.created', id))).toBe(true)

    a.events.length = 0
    const rows = await load(1500)
    await barrier(a, b)
    const about = a.events.filter((e) => e.type !== 'notifications.changed')
    expect(about.some((e) => e.type === 'database.changed' && e.databaseId === database.id)).toBe(true)
    const created = about.filter((e) => e.type === 'page.created')
    expect(created.length).toBeGreaterThan(0)
    expect(created.every((e) => e.parentId === database.id && e.spaceId === space && rows.includes(e.pageId))).toBe(
      true,
    )
    // One for each batch of events, however the events fall into batches.
    expect(about.length).toBeLessThan(15)
    expect(b.events.every((e) => e.type === 'notifications.changed')).toBe(true)
  })

  it('serves many people at once', async () => {
    const space = await app.space([{ subject: { kind: 'everyone' }, role: 'view' }])
    const pageId = await page(space)
    const people = await Promise.all(Array.from({ length: 60 }, (_, i) => app.user(`Reader ${i}`)))
    const many = await Promise.all(people.map((p) => stream(p)))
    const started = Date.now()
    for (let i = 0; i < 20; i++) await updated(pageId, space)
    await Promise.all(many.map((s) => s.until(() => has(s, 'page.updated', pageId))))
    expect(Date.now() - started).toBeLessThan(3000)
    // Twenty saves within one batch reach each person as one message.
    expect(Math.min(...many.map((s) => s.events.filter((e) => e.type === 'page.updated').length))).toBeLessThan(20)
    for (const s of many) s.close()
  })
})
