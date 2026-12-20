import { encodeCollabToken } from '@twigpage/schema/editor'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import type { Docs } from '../../apps/server/src/docs/service.ts'
import {
  agent,
  type Client,
  connect,
  createPage,
  paragraphs,
  rawConnect,
  rawMessages,
  setup,
  typeInto,
  until,
} from '../../apps/server/test/docs/helpers.ts'
import { createTestApp, type TestApp } from '../../apps/server/test/harness.ts'
import { containers, plainText, sleep, stateText, textOfBlock } from './support.ts'

/** Hostile and broken input: ids that are no ids, structures the schema does not allow, floods. */

describe('chaos: hostile input', () => {
  let app: TestApp
  // The docs module's own type: these tests look at its live documents and connections.
  const docs = () => app.ctx.docs as Docs
  const clients: Client[] = []
  beforeAll(async () => {
    app = await createTestApp({ listen: true, config: { MAX_DOCUMENT_MB: '1' } })
  })
  afterAll(async () => {
    for (const client of clients) client.destroy()
    await app.close()
  })
  const open = (pageId: string, user: NonNullable<Parameters<typeof connect>[2]>['user']) => {
    const client = connect(app, pageId, { user })
    clients.push(client)
    return client
  }
  const revision = async (pageId: string) =>
    (
      await app.ctx.db
        .selectFrom('page_docs')
        .select('revision')
        .where('page_id', '=', pageId)
        .executeTakeFirstOrThrow()
    ).revision

  it('stores and reads a page whose mentions, embeds and files name ids that are no UUIDs', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('first') })
    const token = await owner.token('write')
    const edit = await agent(app, token, 'POST', `/pages/${pageId}/edits`, {
      operations: [
        {
          op: 'append',
          blocks: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'see ' },
                { type: 'pageMention', props: { pageId: 'not-a-uuid' } },
                { type: 'userMention', props: { userId: 'nobody' } },
              ],
            },
            { type: 'image', props: { url: 'tp-file:also-not-a-uuid' } },
          ],
        },
      ],
    })
    expect(edit.status).toBe(200)
    // The edit was confirmed, so it must be stored.
    expect(await revision(pageId)).toBe(2)
    for (const format of ['markdown', 'blocks', 'annotated', 'json']) {
      const read = await owner.request('GET', `/pages/${pageId}/content?format=${format}`)
      expect(read.status, format).toBe(200)
    }
  })

  it('treats an upper-case page id like the lower-case one: one live document, one lock', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('alpha', 'beta') })
    const client = open(pageId, owner)
    await client.synced
    const token = await owner.token('write')
    const upper = pageId.toUpperCase()
    const edit = await agent(app, token, 'POST', `/pages/${upper}/edits`, {
      operations: [{ op: 'append', markdown: 'from upper case' }],
    })
    // Either refused as unknown or applied to the one open document; never a second copy of the page in memory.
    if (edit.status === 200) {
      await until(() => plainText(client.fragment).includes('from upper case'), 5000, 'edit reaches the client')
      expect([...docs().live.hocuspocus.documents.keys()].filter((name) => name.toLowerCase() === pageId)).toEqual([
        pageId,
      ])
    } else expect(edit.status).toBe(404)
    const move = await agent(app, token, 'POST', `/pages/${pageId}/move-blocks`, {
      blockIds: ['p0'],
      targetPageId: upper,
    })
    expect(move.status).toBe(400)
  })

  for (const variant of ['unknown element', 'container without content', 'unknown mark'] as const)
    it(`keeps a page readable and editable after a hand-made client wrote ${variant}`, async () => {
      const { owner, space } = await setup(app)
      const pageId = await createPage(app, space, { blocks: paragraphs('keep me', 'second') })
      const evil = open(pageId, owner)
      await evil.synced
      const group = evil.fragment.get(0) as Y.XmlElement
      evil.doc.transact(() => {
        if (variant === 'unknown element') {
          const element = new Y.XmlElement('marquee')
          element.insert(0, [new Y.XmlText('hidden text')])
          group.insert(1, [element])
        } else if (variant === 'container without content') {
          const element = new Y.XmlElement('blockContainer')
          element.setAttribute('id', 'broken')
          group.insert(1, [element])
        } else {
          textOfBlock(containers(evil.fragment).get('p1')!)!.format(0, 3, { blink: {} })
        }
      })
      await until(() => !evil.provider.hasUnsyncedChanges, 5000, 'ack')
      await sleep(400)
      // People keep working: reading through the API, typing, and opening the page again later.
      const read = await owner.request('GET', `/pages/${pageId}/content?format=markdown`)
      expect(read.status).toBe(200)
      expect(read.body.markdown).toContain('keep me')
      evil.destroy()
      await until(() => !docs().live.open(pageId), 5000, 'unload')
      const later = open(pageId, owner)
      await until(() => later.reasons.length > 0 || plainText(later.fragment).includes('keep me'), 5000, 'reopen')
      expect(later.reasons).toEqual([])
      const reread = await owner.request('GET', `/pages/${pageId}/content?format=markdown`)
      expect(reread.status).toBe(200)
      expect(reread.body.markdown).toContain('keep me')
      const token = await owner.token('write')
      const edit = await agent(app, token, 'POST', `/pages/${pageId}/edits`, {
        operations: [{ op: 'append', markdown: 'agent still works' }],
      })
      expect(edit.status).toBe(200)
      // Content that cannot be shown is not dropped without a trace: the raw text is kept in a version.
      if (variant === 'unknown element') {
        const versions = await app.ctx.db
          .selectFrom('page_versions')
          .select('ydoc')
          .where('page_id', '=', pageId)
          .execute()
        const stored = await app.ctx.db
          .selectFrom('page_docs')
          .select('ydoc')
          .where('page_id', '=', pageId)
          .executeTakeFirstOrThrow()
        const kept = [stored.ydoc, ...versions.map((v) => v.ydoc)].some((bytes) =>
          stateText(new Uint8Array(bytes)).includes('hidden text'),
        )
        expect(kept).toBe(true)
      }
    })

  it('ends the derive job even when a stored document cannot be derived', async () => {
    const { space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('x') })
    // A stored document with an element the schema does not know, as an older or broken writer may leave it.
    const doc = new Y.Doc()
    const element = new Y.XmlElement('marquee')
    doc.getXmlFragment('document').insert(0, [element])
    await app.ctx.db
      .updateTable('page_docs')
      .set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)), derive_version: 0 })
      .where('page_id', '=', pageId)
      .execute()
    await app.ctx.jobs.enqueue('docs.rederive', {})
    const outcome = await Promise.race([
      app.ctx.jobs.drain().then(() => 'done'),
      sleep(15_000).then(() => 'still running'),
    ])
    expect(outcome).toBe('done')
  })

  it('refuses one oversized update or edit and lets everybody else go on', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('small page') })
    const honest = open(pageId, owner)
    await honest.synced
    const raw = await rawConnect(app, { cookie: owner.cookie })
    raw.send(rawMessages.auth(pageId, encodeCollabToken()))
    await sleep(300)
    // Above MAX_DOCUMENT_MB (1 MB here), below the WebSocket message limit, so it reaches the size check.
    const big = new Y.Doc()
    big.getText('junk').insert(0, 'x'.repeat(1_060_000))
    raw.send(rawMessages.update(pageId, Y.encodeStateAsUpdate(big)))
    const token = await owner.token('write')
    const edit = (markdown: string) =>
      agent(app, token, 'POST', `/pages/${pageId}/edits`, { operations: [{ op: 'append', markdown }] })
    expect((await edit('y'.repeat(1_060_000))).status).toBe(413)
    await sleep(300)
    raw.ws.close()

    expect((await edit('from an agent')).status).toBe(200)
    expect(typeInto(honest, 0, 'typed ')).toBe(true)
    const texts = async () => JSON.stringify(await docs().blocks(pageId))
    await until(async () => (await texts()).includes('typed small page'), 5000, 'typed text')
    expect(await texts()).toContain('from an agent')
    expect(docs().live.open(pageId)!.getText('junk').length).toBe(0)
  })

  it('does not relay an awareness flood from a read-only connection to the editors', async () => {
    const { owner, space, grant } = await setup(app)
    const viewer = await app.user('Viewer')
    await grant(viewer, 'view')
    const pageId = await createPage(app, space, { blocks: paragraphs('aware') })
    const editor = open(pageId, owner)
    await editor.synced
    let receivedBytes = 0
    editor.socket.on('message', (event: { data: { byteLength: number } }) => {
      receivedBytes += event.data.byteLength
    })
    const raw = await rawConnect(app, { cookie: viewer.cookie })
    raw.send(rawMessages.auth(pageId, encodeCollabToken()))
    await sleep(300)
    const blob = 'y'.repeat(20_000)
    for (let round = 0; round < 10; round++)
      raw.send(
        rawMessages.awareness(
          pageId,
          Array.from({ length: 50 }, (_, i) => ({ client: 10_000 + round * 50 + i, clock: 1, state: { blob } })),
        ),
      )
    await sleep(1500)
    const states = docs().live.open(pageId)!.awareness.getStates()
    // 500 fake clients with 20 kB each would be 10 MB at every editor.
    expect(states.size).toBeLessThan(20)
    expect(receivedBytes).toBeLessThan(500_000)
    raw.ws.close()
  })

  it('survives a client that claims thousands of documents and names that are no ids', async () => {
    const { owner } = await setup(app)
    const documents = docs().live.hocuspocus.documents.size
    const connections = docs().connections.count
    const raw = await rawConnect(app, { cookie: owner.cookie })
    for (let i = 0; i < 300; i++) raw.send(rawMessages.auth(`doc-${i}-${'z'.repeat(i)}`, encodeCollabToken()))
    for (let i = 0; i < 50; i++) raw.send(rawMessages.auth(crypto.randomUUID(), encodeCollabToken()))
    await sleep(1500)
    expect(docs().live.hocuspocus.documents.size).toBe(documents)
    raw.ws.close()
    await sleep(200)
    expect(docs().connections.count).toBe(connections)
  })
})
