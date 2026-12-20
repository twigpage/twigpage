import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { agent, type Client, connect, createPage, setup, textOf, until } from './helpers.ts'

/** Random simultaneous edits: every marker that anybody wrote must end up exactly once, everywhere. */

const seed = Number(process.env['FC_SEED'] ?? Date.now() % 2 ** 31)
console.log(`docs concurrency seed: ${seed} (repeat with FC_SEED=${seed})`)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Types a marker at the start of a block or after a space, so that markers never split each other. */
function typeMarker(client: Client, blockIndex: number, choice: number, marker: string): void {
  const group = client.fragment.get(0) as Y.XmlElement
  const count = group.length
  const container = group.get(blockIndex % count) as Y.XmlElement
  const content = container.get(0) as Y.XmlElement
  const node = content.get(0)
  if (!(node instanceof Y.XmlText)) {
    client.doc.transact(() => content.insert(0, [new Y.XmlText(`${marker} `)]))
    return
  }
  const text = node.toString().replace(/<[^>]*>/g, '')
  const spots = [0, ...[...text].flatMap((c, i) => (c === ' ' ? [i + 1] : []))]
  client.doc.transact(() => node.insert(spots[choice % spots.length]!, `${marker} `))
}

const count = (text: string, marker: string) => text.split(marker).length - 1

async function serverText(app: TestApp, user: TestUser, pageId: string): Promise<string> {
  return (await app.ctx.docs.read(user.actor, pageId, 'markdown')).markdown!
}

describe('docs concurrency', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
  })
  afterAll(() => app.close())

  async function converge(clients: Client[], owner: TestUser, pageId: string, markers: string[], anchors: string[]) {
    await until(
      async () => {
        const texts = clients.map((c) => textOf(c.fragment))
        if (texts.some((t) => t !== texts[0])) return false
        await app.ctx.docs.flush(pageId)
        const stored = await serverText(app, owner, pageId)
        return markers.every((m) => stored.includes(m) && texts[0]!.includes(m))
      },
      20_000,
      'convergence',
    )
    const stored = await serverText(app, owner, pageId)
    const clientText = textOf(clients[0]!.fragment)
    for (const marker of markers) {
      expect(count(stored, marker), marker).toBe(1)
      expect(count(clientText, marker), marker).toBe(1)
    }
    for (const anchor of anchors) expect(stored).toContain(anchor)
  }

  it('random edits of 3 to 8 clients and the server end identical, with every marker exactly once', async () => {
    const action = fc.record({
      server: fc.boolean(),
      who: fc.nat(7),
      block: fc.nat(20),
      spot: fc.nat(50),
      kind: fc.constantFrom('append', 'insert', 'replace_text'),
      pause: fc.integer({ min: 0, max: 15 }),
    })
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 3, max: 8 }),
        fc.array(action, { minLength: 20, maxLength: 60 }),
        async (clientCount, actions) => {
          const { owner, space } = await setup(app)
          const anchors = Array.from({ length: 4 }, (_, i) => `anchor${i}`)
          const pageId = await createPage(app, space, {
            blocks: anchors.map((a, i) => ({ id: `b${i}`, type: 'paragraph', content: `${a} filler` })),
          })
          const clients = Array.from({ length: clientCount }, () => connect(app, pageId, { user: owner }))
          await Promise.all(clients.map((c) => c.synced))
          const markers: string[] = []
          const lanes = new Map<string, typeof actions>()
          actions.forEach((a) => {
            const lane = a.server ? 'server' : `c${a.who % clientCount}`
            lanes.set(lane, [...(lanes.get(lane) ?? []), a])
          })
          let n = 0
          try {
            await Promise.all(
              [...lanes].map(async ([lane, list]) => {
                for (const a of list) {
                  const marker = `M${lane}x${n++}Z`
                  markers.push(marker)
                  await sleep(a.pause)
                  if (lane !== 'server') {
                    typeMarker(clients[Number(lane.slice(1))]!, a.block, a.spot, marker)
                    continue
                  }
                  const operation =
                    a.kind === 'append'
                      ? { op: 'append', markdown: marker }
                      : a.kind === 'insert'
                        ? { op: 'insert', after: `b${a.block % 4}`, markdown: marker }
                        : {
                            op: 'replace_text',
                            blockId: `b${a.block % 4}`,
                            find: anchors[a.block % 4],
                            replace: `${anchors[a.block % 4]} ${marker}`,
                          }
                  await app.ctx.docs.edit(owner.actor, pageId, [operation as never])
                }
              }),
            )
            await converge(clients, owner, pageId, markers, anchors)
            const blocks = await app.ctx.docs.blocks(pageId)
            for (let i = 0; i < 4; i++) expect(blocks.some((b) => b.id === `b${i}`)).toBe(true)
          } finally {
            for (const c of clients) c.destroy()
          }
        },
      ),
      { numRuns: 5, seed, endOnFailure: true },
    )
  }, 180_000)

  it('five agents edit in parallel while two people type', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, {
      blocks: [0, 1, 2].map((i) => ({ id: `b${i}`, type: 'paragraph', content: `anchor${i} text` })),
    })
    const tokens = await Promise.all(Array.from({ length: 5 }, () => owner.token()))
    const people = [connect(app, pageId, { user: owner }), connect(app, pageId, { user: owner })]
    await Promise.all(people.map((c) => c.synced))
    const markers: string[] = []
    const rounds = 12
    try {
      await Promise.all([
        ...tokens.map(async (token, a) => {
          for (let i = 0; i < rounds; i++) {
            const marker = `Ma${a}x${i}Z`
            markers.push(marker)
            const operations =
              i % 3 === 0
                ? [{ op: 'append', markdown: marker }]
                : i % 3 === 1
                  ? [{ op: 'insert', after: `b${i % 3}`, markdown: marker }]
                  : [
                      {
                        op: 'replace_text',
                        blockId: `b${a % 3}`,
                        find: `anchor${a % 3}`,
                        replace: `anchor${a % 3} ${marker}`,
                      },
                    ]
            const reply = await agent(app, token, 'POST', `/pages/${pageId}/edits`, { operations })
            expect(reply.status, JSON.stringify(reply.body)).toBe(200)
          }
        }),
        ...people.map(async (client, p) => {
          for (let i = 0; i < 40; i++) {
            const marker = `Mp${p}x${i}Z`
            markers.push(marker)
            typeMarker(client, i, i * 7, marker)
            await sleep(10)
          }
        }),
      ])
      await converge(people, owner, pageId, markers, ['anchor0', 'anchor1', 'anchor2'])
    } finally {
      for (const c of people) c.destroy()
    }
  }, 120_000)
})
