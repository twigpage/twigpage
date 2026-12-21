import { createServer, connect as netConnect, type Server, type Socket } from 'node:net'
import { sql } from 'kysely'
import { pino } from 'pino'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../src/app.ts'
import { MemoryStorage } from '../../src/files/storage.ts'
import { createTestApp, DEV_HOST, type TestApp } from '../harness.ts'
import { connect, createPage, markdownOf, paragraphs, readBlocks, setup, textOf, typeInto, until } from './helpers.ts'

const stored = async (app: TestApp, pageId: string) =>
  app.ctx.db.selectFrom('page_docs').selectAll().where('page_id', '=', pageId).executeTakeFirstOrThrow()

describe('docs saving and versions', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
  })
  afterAll(() => app.close())

  it('stores derived text, links, authors and the change event together', async () => {
    const { owner, space } = await setup(app)
    const target = await createPage(app, space, { blocks: paragraphs('target') }, 'Target')
    const pageId = await createPage(app, space, {
      blocks: [
        {
          id: 'm',
          type: 'paragraph',
          content: [
            { type: 'text', text: 'see ', styles: {} },
            { type: 'pageMention', props: { pageId: target, blockId: 'p0' } },
          ],
        },
        {
          id: 'l',
          type: 'paragraph',
          content: [{ type: 'link', href: `http://localhost:3000/p/${target}`, content: 'link' }],
        },
      ],
    })
    const events: number[] = []
    app.ctx.bus.on('page.content_changed', (event) => {
      if (event.data.pageId === pageId) events.push(event.data.revision)
    })
    const client = connect(app, pageId, { user: owner })
    await client.synced
    typeInto(client, 0, 'Zebrafish ')
    await until(async () => (await stored(app, pageId)).search_text.includes('Zebrafish'))
    const row = await stored(app, pageId)
    expect(row.derive_version).toBeGreaterThan(0)
    const hit = await sql<{
      n: number
    }>`select count(*)::int as n from page_docs where page_id = ${pageId}::uuid and search_vector @@ plainto_tsquery('simple', 'zebrafish')`.execute(
      app.ctx.db,
    )
    expect(hit.rows[0]!.n).toBe(1)
    const links = await app.ctx.db.selectFrom('page_links').selectAll().where('from_page', '=', pageId).execute()
    expect(links.map((l) => [l.kind, l.to_page, l.to_block]).sort()).toEqual([
      ['link', target, null],
      ['mention', target, 'p0'],
    ])
    const page = await app.ctx.db
      .selectFrom('pages')
      .select(['updated_by', 'updated_by_agent'])
      .where('id', '=', pageId)
      .executeTakeFirstOrThrow()
    expect(page).toEqual({ updated_by: owner.id, updated_by_agent: false })
    const pending = await app.ctx.db
      .selectFrom('page_pending_authors')
      .select('user_id')
      .where('page_id', '=', pageId)
      .execute()
    expect(pending.map((p) => p.user_id)).toEqual([owner.id])
    await app.ctx.bus.idle()
    expect(events.at(-1)).toBe(row.revision)
    client.destroy()
  })

  it('derives outdated rows again', async () => {
    const { space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('rederive me') })
    await app.ctx.db
      .updateTable('page_docs')
      .set({ derive_version: 0, search_text: '' })
      .where('page_id', '=', pageId)
      .execute()
    await app.ctx.jobs.enqueue('docs.rederive', {})
    await app.settle()
    expect((await stored(app, pageId)).search_text).toContain('rederive me')
  })

  it('refuses a corrupt stored document and never overwrites it', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('fine') })
    const garbage = new Uint8Array([1, 200, 3, 4, 99, 0, 7])
    await app.ctx.db
      .updateTable('page_docs')
      .set({ ydoc: Buffer.from(garbage) })
      .where('page_id', '=', pageId)
      .execute()
    const client = connect(app, pageId, { user: owner, noReconnect: true })
    await until(() => client.reasons.length > 0)
    expect(client.reasons[0]).toBe('unavailable')
    typeInto(client, 0, 'x')
    client.destroy()
    expect(
      (await owner.request('POST', `/pages/${pageId}/edits`, { operations: [{ op: 'append', markdown: 'x' }] })).status,
    ).toBe(500)
    await app.ctx.docs.flush()
    expect([...(await stored(app, pageId)).ydoc]).toEqual([...garbage])
  })

  it('merges instead of overwriting when two instances save the same page', async () => {
    const second = await app.restart()
    const secondUrl = second.url
    try {
      const { owner, space } = await setup(app)
      const pageId = await createPage(app, space, { blocks: paragraphs('base') })
      const a = connect(app, pageId, { user: owner })
      const b = connect({ ...app, url: secondUrl } as TestApp, pageId, { user: owner })
      await a.synced
      await b.synced
      for (let i = 0; i < 10; i++) {
        typeInto(a, 0, `A${i} `)
        typeInto(b, 0, `B${i} `)
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
      await until(
        async () => {
          await app.ctx.docs.flush(pageId)
          await second.ctx.docs.flush(pageId)
          // The stored page, not one instance's open copy: an instance only learns the other's typing when one of
          // its own saves meets a newer revision, and here the last save may come from either side.
          const text = (await stored(app, pageId)).search_text
          return ['A9', 'B9', 'A0', 'B0'].every((m) => text.includes(m))
        },
        10_000,
        'both sides stored',
      )
      const text = (await stored(app, pageId)).search_text
      for (let i = 0; i < 10; i++) {
        expect(text).toContain(`A${i}`)
        expect(text).toContain(`B${i}`)
      }
      a.destroy()
      b.destroy()
    } finally {
      await second.stop()
    }
  })

  it('creates, lists, renames, reads and restores versions while two people edit', async () => {
    const { owner, space, grant } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('version one') }, 'First title')
    const named = await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'Start' })
    expect(named).toMatchObject({ kind: 'named', name: 'Start', title: 'First title' })
    const other = await app.user('Other')
    await grant(other, 'edit')
    const a = connect(app, pageId, { user: owner })
    const b = connect(app, pageId, { user: other })
    await a.synced
    await b.synced
    typeInto(a, 0, 'changed by a ')
    await app.ctx.db.updateTable('pages').set({ title: 'Second title' }).where('id', '=', pageId).execute()
    await until(() => textOf(b.fragment).includes('changed by a'))
    await app.ctx.docs.flush(pageId)

    const restoring = owner.ok('POST', `/versions/${named.id}/restore`)
    for (let i = 0; i < 5; i++) {
      typeInto(b, 0, `b${i} `)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await restoring
    await until(() => !textOf(a.fragment).includes('changed by a'), 5000, 'restore reaches a')
    await until(() => textOf(a.fragment) === textOf(b.fragment), 5000, 'a and b equal')
    const list = await owner.ok('GET', `/pages/${pageId}/versions?limit=1`)
    expect(list.items[0].kind).toBe('before_restore')
    expect(list.nextCursor).not.toBeNull()
    const rest = await owner.ok('GET', `/pages/${pageId}/versions?limit=10&cursor=${list.nextCursor}`)
    expect(rest.items.map((v: { kind: string }) => v.kind)).toEqual(['named'])
    expect(list.items[0].authors.map((x: { user: { id: string } }) => x.user.id)).toContain(owner.id)
    const before = await owner.ok('GET', `/versions/${list.items[0].id}/content?format=markdown`)
    expect(before.markdown).toContain('changed by a')
    expect(before.title).toBe('Second title')
    const page = await app.ctx.db.selectFrom('pages').select('title').where('id', '=', pageId).executeTakeFirstOrThrow()
    expect(page.title).toBe('First title')
    // The audit entry says which version it was, with the title the page got back.
    const recorded = await app.ctx.db
      .selectFrom('audit_log')
      .select('data')
      .where('action', '=', 'page.version_restored')
      .where('target_id', '=', pageId)
      .executeTakeFirstOrThrow()
    expect(recorded.data).toEqual({
      versionId: named.id,
      versionAt: named.createdAt,
      versionName: 'Start',
      name: 'First title',
    })

    const renamed = await owner.ok('PATCH', `/versions/${named.id}`, { name: 'Renamed' })
    expect(renamed.name).toBe('Renamed')
    const ydoc = await app.http.inject({
      method: 'GET',
      url: `/api/v1/versions/${named.id}/ydoc`,
      headers: { cookie: owner.cookie },
    })
    expect(ydoc.headers['content-type']).toBe('application/octet-stream')
    expect(ydoc.rawPayload.length).toBeGreaterThan(10)

    const viewer = await app.user('Viewer')
    await grant(viewer, 'view')
    expect((await viewer.request('GET', `/pages/${pageId}/versions`)).status).toBe(200)
    expect((await viewer.request('POST', `/versions/${named.id}/restore`)).status).toBe(403)
    expect((await viewer.request('POST', `/pages/${pageId}/versions`, { name: 'x' })).status).toBe(403)
    const stranger = await app.user('Stranger')
    expect((await stranger.request('GET', `/versions/${named.id}/content`)).status).toBe(404)
    a.destroy()
    b.destroy()
  })

  it('keeps automatic versions after a pause, only when something changed', async () => {
    const quick = await createTestApp({ config: { VERSION_IDLE_MINUTES: '0', VERSION_INTERVAL_MINUTES: '60' } })
    try {
      const { owner, space } = await setup(quick)
      const pageId = await createPage(quick, space, { blocks: paragraphs('auto') })
      const run = async () => {
        await quick.ctx.jobs.enqueue('docs.versions', {})
        await quick.settle()
        return (await owner.ok('GET', `/pages/${pageId}/versions`)).items
      }
      expect(await run()).toEqual([])
      await owner.ok('POST', `/pages/${pageId}/edits`, { operations: [{ op: 'append', markdown: 'more' }] })
      const one = await run()
      expect(one.map((v: { kind: string }) => v.kind)).toEqual(['auto'])
      expect(one[0].authors[0].user.id).toBe(owner.id)
      expect(await run()).toHaveLength(1)
    } finally {
      await quick.close()
    }
  })

  it('moves blocks to another page in one step, keeping their ids', async () => {
    const { owner, space } = await setup(app)
    const from = await createPage(app, space, { blocks: paragraphs('stay', 'go', 'also go') })
    const to = await createPage(app, space, {
      blocks: [{ id: 'other', type: 'paragraph', content: 'target' }],
    })
    await owner.ok('POST', `/pages/${from}/move-blocks`, { blockIds: ['p1', 'p2'], targetPageId: to })
    expect((await readBlocks(owner, from)).map((b) => b.id)).toEqual(['p0'])
    expect((await readBlocks(owner, to)).map((b) => b.id)).toEqual(['other', 'p1', 'p2'])
    expect(markdownOf(await readBlocks(owner, to))).toEqual(['target', 'go', 'also go'])
    const revisions = await app.ctx.db
      .selectFrom('page_docs')
      .select(['page_id', 'revision'])
      .where('page_id', 'in', [from, to])
      .execute()
    expect(revisions.every((r) => r.revision === 2)).toBe(true)
    const conflict = await owner.request('POST', `/pages/${to}/move-blocks`, { blockIds: ['p1'], targetPageId: to })
    expect(conflict.status).toBe(400)
  })

  it('keeps changes in memory while the database is unreachable and stores them afterwards', async () => {
    const proxy = await tcpProxy(DEV_HOST, 5440)
    const url = new URL(app.config.DATABASE_URL)
    url.host = `127.0.0.1:${proxy.port}`
    const cut = await createApp(
      { ...app.config, DATABASE_URL: url.toString(), DATABASE_POOL_SIZE: 4 },
      {
        storage: new MemoryStorage(),
        log: pino({ level: 'silent' }),
      },
    )
    const cutUrl = await cut.http.listen({ host: '127.0.0.1', port: 0 })
    const via = { ...app, url: cutUrl } as TestApp
    try {
      const { owner, space } = await setup(app)
      const pageId = await createPage(app, space, { blocks: paragraphs('outage') })
      const client = connect(via, pageId, { user: owner })
      await client.synced
      typeInto(client, 0, 'before ')
      await until(async () => (await app.ctx.docs.read(owner.actor, pageId, 'markdown')).markdown!.includes('before'))
      proxy.cut(true)
      for (let i = 0; i < 10; i++) {
        typeInto(client, 0, `during${i} `)
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      await new Promise((resolve) => setTimeout(resolve, 1500))
      client.destroy()
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect((await app.ctx.docs.read(owner.actor, pageId, 'markdown')).markdown).not.toContain('during9')
      proxy.cut(false)
      await until(
        async () => (await app.ctx.docs.read(owner.actor, pageId, 'markdown')).markdown!.includes('during9'),
        20_000,
        'saved after outage',
      )
      const md = (await app.ctx.docs.read(owner.actor, pageId, 'markdown')).markdown!
      for (let i = 0; i < 10; i++) expect(md).toContain(`during${i} `)
    } finally {
      proxy.cut(false)
      await cut.stop()
      await proxy.close()
    }
  })
})

/** A TCP proxy whose connections can be cut, to simulate a database that is unreachable for a while. */
async function tcpProxy(host: string, port: number) {
  const sockets = new Set<Socket>()
  let down = false
  const server: Server = createServer((client) => {
    if (down) return client.destroy()
    const upstream = netConnect(port, host)
    sockets.add(client).add(upstream)
    client.pipe(upstream).pipe(client)
    const end = () => {
      client.destroy()
      upstream.destroy()
      sockets.delete(client)
      sockets.delete(upstream)
    }
    client.on('error', end).on('close', end)
    upstream.on('error', end).on('close', end)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as { port: number }).port,
    cut(value: boolean) {
      down = value
      if (value) for (const socket of sockets) socket.destroy()
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
