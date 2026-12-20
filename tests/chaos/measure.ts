import { parseArgs } from 'node:util'
import * as Y from 'yjs'
import { type Client, connect, createPage, paragraphs, setup, until } from '../../apps/server/test/docs/helpers.ts'
import { createTemplate, createTestApp, dropTemplate, type TestApp } from '../../apps/server/test/harness.ts'
import { containers, sleep, startChild, stopChild, textOfBlock, via } from './support.ts'

/**
 * Measurements: growth of a stored document over many small edits and the time to open it; server memory after many
 * pages were opened and closed; many connections and what a permission change costs them.
 *
 *   node --import tsx tests/chaos/measure.ts --edits 20000 --pages 2000 --connections 1000
 */

const { values } = parseArgs({
  options: {
    edits: { type: 'string', default: '20000' },
    pages: { type: 'string', default: '2000' },
    connections: { type: 'string', default: '1000' },
  },
})
const EDITS = Number(values.edits)
const PAGES = Number(values.pages)
const CONNECTIONS = Number(values.connections)
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`
const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} kB`

async function storedSize(app: TestApp, pageId: string): Promise<number> {
  const row = await app.ctx.db
    .selectFrom('page_docs')
    .select('ydoc')
    .where('page_id', '=', pageId)
    .executeTakeFirstOrThrow()
  return row.ydoc.length
}

async function growth(app: TestApp, target: TestApp): Promise<void> {
  const { owner, space } = await setup(app)
  const pageId = await createPage(app, space, {
    blocks: paragraphs(...Array.from({ length: 20 }, (_, i) => `Line ${i}`)),
  })
  const client = connect(target, pageId, { user: owner })
  await client.synced
  const before = await storedSize(app, pageId)
  const started = performance.now()
  // Typing and correcting: words typed letter by letter, every third word deleted again letter by letter.
  let edits = 0
  let word = 0
  while (edits < EDITS) {
    const text = textOfBlock(containers(client.fragment).get(`p${word % 20}`)!)!
    const letters = `w${word}`.padEnd(6, 'x')
    const at = text.length
    for (const letter of letters) {
      client.doc.transact(() => text.insert(text.length, letter))
      edits++
    }
    if (word % 3 === 0)
      for (let i = letters.length - 1; i >= 0; i--) {
        client.doc.transact(() => text.delete(at + i, 1))
        edits++
      }
    word++
    if (word % 50 === 0) await until(() => !client.provider.hasUnsyncedChanges, 60_000, 'acks')
  }
  await until(() => !client.provider.hasUnsyncedChanges, 60_000, 'acks')
  const typingMs = performance.now() - started
  client.destroy()
  await sleep(2000)
  const after = await storedSize(app, pageId)
  const stored = await app.ctx.db
    .selectFrom('page_docs')
    .select('ydoc')
    .where('page_id', '=', pageId)
    .executeTakeFirstOrThrow()
  // The same visible content written fresh, for comparison.
  const doc = new Y.Doc()
  Y.applyUpdate(doc, new Uint8Array(stored.ydoc))
  const blocks = await app.ctx.docs.blocks(pageId)
  const fresh = await (app.ctx.docs as unknown as { pool: { run(t: object): Promise<Uint8Array> } }).pool.run({
    kind: 'build',
    blocks,
  })
  const opens: number[] = []
  for (let i = 0; i < 5; i++) {
    const t = performance.now()
    const reader: Client = connect(target, pageId, { user: owner })
    await reader.synced
    opens.push(performance.now() - t)
    reader.destroy()
    await sleep(500)
  }
  const reads: number[] = []
  for (let i = 0; i < 5; i++) {
    const t = performance.now()
    await app.ctx.docs.blocks(pageId)
    reads.push(performance.now() - t)
  }
  console.log(`growth: ${EDITS} edits typed in ${(typingMs / 1000).toFixed(1)} s`)
  console.log(
    `  stored document: ${kb(before)} before, ${kb(after)} after; same content written fresh: ${kb(fresh.length)}`,
  )
  console.log(`  open over WebSocket until synced: ${opens.map((ms) => ms.toFixed(0)).join(' ')} ms`)
  console.log(`  read blocks (worker): ${reads.map((ms) => ms.toFixed(0)).join(' ')} ms`)
}

async function memory(app: TestApp, server: Awaited<ReturnType<typeof startChild>>): Promise<void> {
  const target = via(app, server.url)
  const { owner, space } = await setup(app)
  const pages: string[] = []
  for (let i = 0; i < PAGES; i++)
    pages.push(await createPage(app, space, { blocks: paragraphs(`Page ${i} text`, 'more text', 'and more') }))
  type Memory = { heapUsed: number; rss: number; external: number; documents: number; connections: number }
  const sample = async () => {
    await server.call('gc')
    await sleep(200)
    await server.call('gc')
    return server.call<Memory>('memory')
  }
  const openClose = async (list: string[]) => {
    for (let i = 0; i < list.length; i += 20)
      await Promise.all(
        list.slice(i, i + 20).map(async (pageId, n) => {
          const client = connect(target, pageId, { user: owner })
          await client.synced
          const text = textOfBlock(containers(client.fragment).get('p1')!)!
          client.doc.transact(() => text.insert(0, `edit ${n} `))
          await until(() => !client.provider.hasUnsyncedChanges, 10_000, 'ack')
          client.destroy()
        }),
      )
  }
  await openClose(pages.slice(0, 100))
  await sleep(2000)
  const base = await sample()
  const started = performance.now()
  await openClose(pages)
  const seconds = (performance.now() - started) / 1000
  await sleep(3000)
  const end = await sample()
  const stored = await app.ctx.db
    .selectFrom('page_docs')
    .select(({ fn }) => fn.countAll<number>().as('n'))
    .where('page_id', 'in', pages)
    .where('revision', '>', 1)
    .executeTakeFirstOrThrow()
  console.log(
    `memory: ${PAGES} pages opened, edited and closed in ${seconds.toFixed(0)} s; ${stored.n} stored with the edit`,
  )
  console.log(
    `  after 100 pages: heap ${mb(base.heapUsed)}, rss ${mb(base.rss)}, documents ${base.documents}, connections ${base.connections}`,
  )
  console.log(
    `  after ${PAGES} more: heap ${mb(end.heapUsed)}, rss ${mb(end.rss)}, documents ${end.documents}, connections ${end.connections}`,
  )

  // Many connections at once, and the cost of a permission change for them.
  const open: Client[] = []
  const t0 = performance.now()
  for (let i = 0; i < CONNECTIONS; i += 50) {
    const batch = Array.from({ length: Math.min(50, CONNECTIONS - i) }, (_, n) =>
      connect(target, pages[(i + n) % 20]!, { user: owner }),
    )
    await Promise.all(batch.map((c) => c.synced))
    open.push(...batch)
  }
  const connectS = (performance.now() - t0) / 1000
  const loaded = await sample()
  const typist = open[0]!
  const ack = async () => {
    const t = performance.now()
    const text = textOfBlock(containers(typist.fragment).get('p0')!)!
    typist.doc.transact(() => text.insert(0, 'k'))
    await until(() => !typist.provider.hasUnsyncedChanges, 60_000, 'ack')
    return performance.now() - t
  }
  const quiet = await ack()
  // A page move makes the server check every open connection again; typing waits meanwhile.
  const moved = await fetch(`${server.url}/api/v1/pages/${pages[25]}/move`, {
    method: 'POST',
    headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrfToken, 'content-type': 'application/json' },
    body: JSON.stringify({ spaceId: space, parentId: pages[26] }),
  })
  // The check runs after the move's event; type for a while and keep the slowest answer.
  let during = 0
  for (const end = performance.now() + 3000; performance.now() < end; ) during = Math.max(during, await ack())
  console.log(
    `connections: ${CONNECTIONS} opened in ${connectS.toFixed(1)} s; heap ${mb(loaded.heapUsed)}, rss ${mb(loaded.rss)}`,
  )
  console.log(
    `  keystroke ack: ${quiet.toFixed(0)} ms quiet, ${during.toFixed(0)} ms right after a page move (move answer ${moved.status})`,
  )
  for (const client of open) client.destroy()
}

process.env.TWIGPAGE_TEST_RUN = `measure${process.pid}`
await createTemplate()
const app = await createTestApp({
  config: { LOG_LEVEL: 'error', SAVE_DEBOUNCE_MS: '2000', SAVE_MAX_DEBOUNCE_MS: '10000' },
})
let server: Awaited<ReturnType<typeof startChild>> | null = null
try {
  server = await startChild(app.config, 0, { execArgv: ['--expose-gc'] })
  await growth(app, via(app, server.url))
  await memory(app, server)
} finally {
  if (server) await stopChild(server)
  await app.close()
  await dropTemplate()
}
process.exit(0)
