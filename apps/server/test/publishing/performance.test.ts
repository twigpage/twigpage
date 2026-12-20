import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type PublishTest, paragraph, publishTest } from './support.ts'

/** A site with 500 pages: how long a run after a one-page change takes, and whether live work stays fluent. */
describe('publishing a large site', () => {
  let t: PublishTest
  let siteId: string
  let pageId: string
  const PAGES = 500

  beforeAll(async () => {
    t = await publishTest()
    const root = await t.page('Handbook', null, [paragraph('Start.')])
    const sections: string[] = []
    for (let s = 0; s < 10; s++) sections.push((await t.page(`Section ${s}`, root.id, [paragraph(`Section ${s}.`)])).id)
    for (let i = 0; i < PAGES - 11; i++) {
      const blocks = Array.from({ length: 8 }, (_, b) =>
        paragraph(`Page ${i} paragraph ${b}: some words about topic ${i % 37}.`),
      )
      const page = await t.page(`Topic ${i}`, sections[i % 10]!, [
        { type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: `Heading ${i}`, styles: {} }] },
        ...blocks,
      ])
      if (i === 123) pageId = page.id
    }
    siteId = (await t.site(root.id)).id
  }, 300_000)
  afterAll(() => t.close())

  it('publishes a one-page change quickly and keeps the event loop free', async () => {
    let started = performance.now()
    await t.publish()
    const first = performance.now() - started
    const [initial] = await t.runs(siteId)
    expect(initial).toMatchObject({ status: 'succeeded', pages: PAGES })

    await t.admin.ok('POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'append', blocks: [paragraph('Fresh change.')] }],
    })
    const delay = monitorEventLoopDelay({ resolution: 5 })
    delay.enable()
    started = performance.now()
    await t.publish()
    const second = performance.now() - started
    delay.disable()
    const [run] = await t.runs(siteId)
    expect(run).toMatchObject({ status: 'succeeded', pages: PAGES })
    const page = await readFile(join(t.folder, 'site', 'section-3', 'topic-123.html'), 'utf8')
    expect(page).toContain('Fresh change.')
    const maxDelay = delay.max / 1e6
    console.log(
      `500 pages: first run ${Math.round(first)} ms, one change ${Math.round(second)} ms, ${run!.uploaded} files uploaded, ` +
        `event loop delay p99 ${Math.round(delay.percentile(99) / 1e6)} ms, max ${Math.round(maxDelay)} ms`,
    )
    expect(run!.uploaded).toBeLessThan(40)
    expect(second).toBeLessThan(15_000)
    expect(delay.percentile(99) / 1e6).toBeLessThan(50)
  }, 300_000)
})
