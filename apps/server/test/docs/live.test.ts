import { COLLAB_PATH, encodeCollabToken } from '@twigpage/schema/editor'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import * as Y from 'yjs'
import { systemActor } from '../../src/core/actor.ts'
import { createTestApp, type TestApp } from '../harness.ts'
import {
  connect,
  createPage,
  grantSpace,
  paragraphs,
  rawConnect,
  rawMessages,
  setup,
  textOf,
  typeInto,
  until,
} from './helpers.ts'

describe('docs live connections', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
  })
  afterAll(() => app.close())

  const text = async (pageId: string) => JSON.stringify(await app.ctx.docs.blocks(pageId))
  const emit = (data: { targetIds: string[]; userIds: string[] | null }) =>
    app.ctx.transaction(systemActor(), (tx) => tx.emit('access.changed', data))

  it('refuses missing sign-in, another schema version and pages without access, each with its own reason', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('secret') })
    const stranger = await app.user('Stranger')
    const cases = [
      [{}, 'unauthenticated'],
      [{ user: owner, schemaVersion: 999 }, 'schema-version'],
      [{ user: stranger }, 'no-access'],
      [{ token: 'twp_invalid' }, 'unauthenticated'],
    ] as const
    for (const [options, reason] of cases) {
      const client = connect(app, pageId, { ...options, noReconnect: true })
      await until(() => client.reasons.length > 0, 5000, reason)
      expect(client.reasons[0]).toBe(reason)
      expect(textOf(client.fragment)).toBe('')
      client.destroy()
    }
    const missing = connect(app, '01a280a8-56a2-7925-a1ba-f1a8a12c7739', { user: owner, noReconnect: true })
    await until(() => missing.reasons.length > 0)
    expect(missing.reasons[0]).toBe('no-access')
    missing.destroy()
  })

  it('refuses WebSockets from another origin', async () => {
    const ws = new WebSocket(`${app.url.replace(/^http/, 'ws')}${COLLAB_PATH}`, {
      headers: { origin: 'https://evil.example.com' },
    })
    const status = await new Promise<number>((resolve) =>
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0)),
    )
    expect(status).toBe(403)
    const ok = await rawConnect(app, { origin: 'http://localhost:3000' })
    ok.ws.close()
  })

  it('accepts access tokens; read tokens and the view role get read-only connections', async () => {
    const { owner, space, grant } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('start') })
    const writer = connect(app, pageId, { token: await owner.token('write') })
    await writer.synced
    expect(writer.readOnly).toBe(false)
    typeInto(writer, 0, 'agent ')
    await until(async () => (await text(pageId)).includes('agent start'))

    const reader = connect(app, pageId, { token: await owner.token('read') })
    const viewer = await app.user('Viewer')
    await grant(viewer, 'view')
    const viewing = connect(app, pageId, { user: viewer })
    await reader.synced
    await viewing.synced
    expect(reader.readOnly).toBe(true)
    expect(viewing.readOnly).toBe(true)
    typeInto(reader, 0, 'READER ')
    typeInto(viewing, 0, 'VIEWER ')
    typeInto(writer, 0, 'later ')
    await until(async () => (await text(pageId)).includes('later'))
    await app.ctx.docs.flush(pageId)
    expect(await text(pageId)).not.toMatch(/READER|VIEWER/)
    expect(textOf(writer.fragment)).not.toMatch(/READER|VIEWER/)
    for (const client of [writer, reader, viewing]) client.destroy()
  })

  it('drops updates of a hand-made client on a read-only connection', async () => {
    const { space, grant } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('untouched') })
    const viewer = await app.user('Viewer')
    await grant(viewer, 'comment')
    const raw = await rawConnect(app, { cookie: viewer.cookie })
    raw.send(rawMessages.auth(pageId, encodeCollabToken()))
    await until(() => raw.received.length > 0)
    const fake = new Y.Doc()
    fake.getXmlFragment('document').insert(0, [new Y.XmlText('INJECTED')])
    raw.send(rawMessages.update(pageId, Y.encodeStateAsUpdate(fake)))
    raw.send(rawMessages.syncStep1(pageId, new Uint8Array([0])))
    await new Promise((resolve) => setTimeout(resolve, 300))
    raw.ws.close()
    await app.ctx.docs.flush(pageId)
    expect(await text(pageId)).not.toContain('INJECTED')
    expect(await text(pageId)).toContain('untouched')
  })

  it('sets the name in presence on the server and keeps clients from speaking for others', async () => {
    const { owner, space, grant } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('x') })
    const other = await app.user('Other Person')
    await grant(other, 'edit')
    const watcher = connect(app, pageId, { user: owner })
    const liar = connect(app, pageId, { user: other })
    await watcher.synced
    await liar.synced
    liar.provider.setAwarenessField('user', { name: 'Owner', color: '#ff0000' })
    const states = () => [...watcher.provider.awareness!.getStates().entries()]
    await until(() => states().some(([id]) => id === liar.doc.clientID))
    const seen = watcher.provider.awareness!.getStates().get(liar.doc.clientID)!
    expect(seen['user']).toEqual({ id: other.id, name: 'Other Person', agent: false, color: '#ff0000' })
    // A hand-made client claims the watcher's client id.
    const raw = await rawConnect(app, { cookie: other.cookie })
    raw.send(rawMessages.auth(pageId, encodeCollabToken()))
    await until(() => raw.received.length > 0)
    raw.send(
      rawMessages.awareness(pageId, [
        { client: watcher.doc.clientID, clock: 999, state: { user: { name: 'Hijack' } } },
      ]),
    )
    raw.send(rawMessages.awareness(pageId, [{ client: 4242, clock: 1, state: { user: { name: 'Hijack' } } }]))
    await until(() => states().some(([id]) => id === 4242))
    const own = watcher.provider.awareness!.getStates().get(watcher.doc.clientID)
    expect(JSON.stringify(own ?? {})).not.toContain('Hijack')
    expect(watcher.provider.awareness!.getStates().get(4242)!['user'].name).toBe('Other Person')
    raw.ws.close()
    watcher.destroy()
    liar.destroy()
  })

  it('closes connections within two seconds when access is withdrawn, and saves nothing sent afterwards', async () => {
    const { owner, space, grant } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('shared') })
    const editor = await app.user('Editor')
    await grant(editor, 'edit')
    const client = connect(app, pageId, { user: editor })
    const raw = await rawConnect(app, { cookie: editor.cookie })
    raw.send(rawMessages.auth(pageId, encodeCollabToken()))
    await client.synced
    await until(() => raw.received.length > 0)
    typeInto(client, 0, 'before ')
    await until(async () => (await text(pageId)).includes('before shared'))

    const started = Date.now()
    await app.ctx.db.deleteFrom('grants').where('subject_id', '=', editor.id).execute()
    await emit({ targetIds: [space], userIds: null })
    // Sent after the withdrawal was committed: must not be stored.
    const late = new Y.Doc()
    late.getXmlFragment('document').insert(0, [new Y.XmlText('AFTER-WITHDRAWAL')])
    raw.send(rawMessages.update(pageId, Y.encodeStateAsUpdate(late)))
    raw.send(rawMessages.syncStep1(pageId, new Uint8Array([0])))
    await until(() => client.reasons.includes('no-access'), 2000, 'close')
    expect(Date.now() - started).toBeLessThan(2000)
    await raw.closed
    const receivedBefore = raw.received.length
    typeInto(client, 0, 'AFTER ')
    await new Promise((resolve) => setTimeout(resolve, 300))
    await app.ctx.docs.flush(pageId)
    const stored = await text(pageId)
    expect(stored).toContain('before shared')
    expect(stored).not.toMatch(/AFTER/)
    expect(raw.received.length).toBe(receivedBefore)
    void owner
    client.destroy()
  })

  it('downgrades an editor to read-only through a new connection', async () => {
    const { space, grant } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('doc') })
    const editor = await app.user('Editor')
    await grant(editor, 'edit')
    const client = connect(app, pageId, { user: editor })
    await client.synced
    expect(client.readOnly).toBe(false)
    await grantSpace(app, space, editor, 'view')
    await emit({ targetIds: [space], userIds: [editor.id] })
    await until(() => client.reasons.includes('access-changed'), 2000)
    await until(() => client.readOnly, 5000, 'read-only again')
    typeInto(client, 0, 'NOPE ')
    await new Promise((resolve) => setTimeout(resolve, 300))
    await app.ctx.docs.flush(pageId)
    expect(await text(pageId)).not.toContain('NOPE')
    client.destroy()
  })

  it('ends connections of deleted pages, disabled accounts and ended sessions', async () => {
    const { owner, space, grant } = await setup(app)
    const deletedPage = await createPage(app, space, { blocks: paragraphs('a') })
    const other = await createPage(app, space, { blocks: paragraphs('b') })
    const one = connect(app, deletedPage, { user: owner })
    await one.synced
    await app.ctx.transaction(systemActor(), (tx) =>
      tx.emit('page.deleted', { pageId: deletedPage, spaceId: space, parentId: null, pageIds: [deletedPage] }),
    )
    await until(() => one.reasons.includes('deleted'), 2000)
    one.destroy()

    const disabled = await app.user('Leaving')
    await grant(disabled, 'edit')
    const two = connect(app, other, { user: disabled })
    await two.synced
    await app.ctx.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', disabled.id).execute()
    await emit({ targetIds: [], userIds: [disabled.id] })
    await until(() => two.reasons.includes('no-access'), 2000)
    two.destroy()

    const ended = await app.user('Ended')
    await grant(ended, 'edit')
    const three = connect(app, other, { user: ended })
    await three.synced
    await app.ctx.db.deleteFrom('sessions').where('user_id', '=', ended.id).execute()
    await (app.ctx.docs as unknown as { connections: { revalidate(): Promise<void> } }).connections.revalidate()
    await until(() => three.reasons.includes('no-access'), 2000)
    three.destroy()
  })
})
