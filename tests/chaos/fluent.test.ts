import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  agent,
  type Client,
  connect,
  createPage,
  paragraphs,
  setup,
  textOf,
  typeInto,
  until,
} from '../../apps/server/test/docs/helpers.ts'
import { createTestApp, type TestApp } from '../../apps/server/test/harness.ts'
import { samplePage } from '../../packages/schema/test/markdown/sample.ts'
import { sleep } from './support.ts'

/** Work on a long page happens in worker threads: people typing on other pages must not notice it. */
describe('chaos: typing while a long page is changed', () => {
  let app: TestApp
  const clients: Client[] = []
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
  })
  afterAll(async () => {
    for (const client of clients) client.destroy()
    await app.close()
  })

  it('keeps typing on another page fluent while agents change a page with 3,000 blocks', async () => {
    const { owner, space } = await setup(app)
    const long = await createPage(app, space, { blocks: samplePage(3000) as never })
    const other = await createPage(app, space, { blocks: paragraphs('start') })
    const open = async (pageId: string) => {
      const client = connect(app, pageId, { user: owner })
      clients.push(client)
      await client.synced
      return client
    }
    const typist = await open(other)
    const reader = await open(other)
    const watcher = await open(long)
    const token = await owner.token('write')

    /** Milliseconds until the second person sees each of `count` words. */
    const type = async (label: string, count: number): Promise<number[]> => {
      const times: number[] = []
      for (let i = 0; i < count; i++) {
        const word = `${label}${i};`
        const start = performance.now()
        typeInto(typist, 0, word)
        await until(() => textOf(reader.fragment).includes(word), 10_000, word)
        times.push(performance.now() - start)
        await sleep(40)
      }
      return times.sort((a, b) => a - b)
    }

    const quiet = await type('quiet', 40)
    let edits = 0
    let working = true
    const agents = Promise.all(
      [1, 2, 3].map(async (n) => {
        while (working) {
          const reply = await agent(app, token, 'POST', `/pages/${long}/edits`, {
            operations: [{ op: 'append', markdown: `Change ${n}-${edits}` }],
          })
          expect(reply.status).toBe(200)
          edits += 1
        }
      }),
    )
    const busy = await type('busy', 100)
    working = false
    await agents
    await until(() => (textOf(watcher.fragment).match(/Change \d-\d+/g) ?? []).length === edits, 10_000, 'all changes')

    const at = (times: number[], share: number) => Math.round(times[Math.floor((times.length - 1) * share)]!)
    const line = (times: number[]) =>
      `median ${at(times, 0.5)} ms, 95 % ${at(times, 0.95)} ms, slowest ${at(times, 1)} ms`
    console.log(`typing: quiet ${line(quiet)}; during ${edits} changes ${line(busy)}`)
    // Converting the page takes far longer than this; on the main thread it would show in every second word.
    // The agent did work at the same time; how often depends on how busy the host is.
    expect(edits).toBeGreaterThan(1)
    expect(at(busy, 0.5)).toBeLessThan(150)
    expect(at(busy, 0.95)).toBeLessThan(600)
  })
})
