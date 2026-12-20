import { monitorEventLoopDelay } from 'node:perf_hooks'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../harness.ts'
import { connect, createPage, paragraphs, setup, typeInto, until } from './helpers.ts'

/**
 * Converting a page with 3,000 blocks costs 100 ms and more of CPU. That work runs in worker threads, so typing on other
 * pages must stay fluent while the big page is edited, saved, read and versioned.
 */
describe('docs performance', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
  })
  afterAll(() => app.close())

  it('keeps the event loop responsive while a page with 3,000 blocks is changed', async () => {
    const { owner, space } = await setup(app)
    const texts = Array.from(
      { length: 3000 },
      (_, i) => `Block ${i} with a sentence of ordinary length for a wiki page.`,
    )
    const big = await createPage(app, space, { blocks: paragraphs(...texts) })
    const small = await createPage(app, space, { blocks: paragraphs('small page') })
    const typist = connect(app, small, { user: owner })
    const watcher = connect(app, big, { user: owner })
    await typist.synced
    await watcher.synced

    const delay = monitorEventLoopDelay({ resolution: 5 })
    delay.enable()
    const timings: number[] = []
    const typing = (async () => {
      for (let i = 0; i < 100; i++) {
        typeInto(typist, 0, `k${i} `)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    })()
    for (let i = 0; i < 10; i++) {
      const started = performance.now()
      await owner.ok('POST', `/pages/${big}/edits`, {
        operations: [{ op: 'replace_text', blockId: `p${i * 100}`, find: 'ordinary', replace: `changed ${i}` }],
      })
      timings.push(performance.now() - started)
    }
    const read = performance.now()
    await owner.ok('GET', `/pages/${big}/content?format=markdown`)
    const readMs = performance.now() - read
    await typing
    delay.disable()
    const p99 = delay.percentile(99) / 1e6
    const max = delay.max / 1e6
    timings.sort((a, b) => a - b)
    console.log(
      `3,000 blocks: edit p50 ${timings[5]!.toFixed(0)} ms, max ${timings[9]!.toFixed(0)} ms; markdown read ${readMs.toFixed(0)} ms; event loop delay p99 ${p99.toFixed(1)} ms, max ${max.toFixed(1)} ms`,
    )
    await until(async () => JSON.stringify(await app.ctx.docs.blocks(small)).includes('k99'))
    expect(p99).toBeLessThan(100)
    typist.destroy()
    watcher.destroy()
  }, 120_000)
})
