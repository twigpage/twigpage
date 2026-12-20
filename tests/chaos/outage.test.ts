import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { type Client, connect, createPage, paragraphs, setup, until } from '../../apps/server/test/docs/helpers.ts'
import { createTestApp, DEV_HOST, type TestApp, type TestUser } from '../../apps/server/test/harness.ts'
import { type Child, containers, startChild, stateText, stopChild, tcpProxy, textOfBlock } from './support.ts'

/**
 * A browser that connects while the database is away must hear "try again later", not a final refusal. Found by the
 * soak test: a person came back online during a database restart, her editor became read-only for good, and nothing
 * she had typed offline was ever stored.
 */

describe('chaos: database outage while browsers connect', () => {
  let app: TestApp
  let proxy: Awaited<ReturnType<typeof tcpProxy>>
  let server: Child
  const clients: Client[] = []
  beforeAll(async () => {
    app = await createTestApp()
    proxy = await tcpProxy(DEV_HOST, 5440)
    const url = new URL(app.config.DATABASE_URL)
    url.host = `127.0.0.1:${proxy.port}`
    server = await startChild({ ...app.config, DATABASE_URL: url.toString() }, 0, { output: 'ignore' })
  })
  afterAll(async () => {
    for (const client of clients) client.destroy()
    await stopChild(server, 'SIGTERM')
    await proxy.close()
    await app.close()
  })
  const open = (pageId: string, user: TestUser, offline?: Y.Doc) => {
    const client = connect({ ...app, url: server.url } as TestApp, pageId, { user })
    if (offline) Y.applyUpdate(client.doc, Y.encodeStateAsUpdate(offline))
    clients.push(client)
    return client
  }

  it('answers "unavailable" while the database is away, and stores the offline text once it is back', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('base') })
    const tab = open(pageId, owner)
    await tab.synced
    tab.destroy()
    const node = textOfBlock(containers(tab.fragment).get('p0')!)!
    tab.doc.transact(() => node.insert(node.length, ' TYPED-OFFLINE'))
    proxy.cut(true)
    try {
      const during = open(pageId, owner, tab.doc)
      await until(() => during.reasons.length > 0, 15_000, 'an answer while the database is away')
      expect(during.reasons[0]).toBe('unavailable')
      during.destroy()
    } finally {
      proxy.cut(false)
    }
    const back = open(pageId, owner, tab.doc)
    await back.synced
    await until(() => !back.provider.hasUnsyncedChanges, 10_000, 'offline text sent')
    await until(
      async () => {
        const row = await app.ctx.db
          .selectFrom('page_docs')
          .select('ydoc')
          .where('page_id', '=', pageId)
          .executeTakeFirst()
        return !!row && stateText(new Uint8Array(row.ydoc)).includes('TYPED-OFFLINE')
      },
      15_000,
      'offline text stored',
    )
  })
})
