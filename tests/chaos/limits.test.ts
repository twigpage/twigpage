import { MAX_BLOCK_DEPTH, MAX_MARKDOWN_CHARS, MAX_PAGE_BLOCKS } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { AppError } from '../../apps/server/src/core/errors.ts'
import { WorkerPool } from '../../apps/server/src/docs/pool.ts'
import type { Docs } from '../../apps/server/src/docs/service.ts'
import {
  agent,
  type Client,
  connect,
  createPage,
  paragraphs,
  setup,
  until,
} from '../../apps/server/test/docs/helpers.ts'
import { createTestApp, type TestApp } from '../../apps/server/test/harness.ts'
import { containers, plainText, stateText, textOfBlock } from './support.ts'

/** Limits that keep one page from costing the server: worker memory and time, sizes, unsafe and deep content. */

const markdown = (blocks: number) =>
  Array.from({ length: blocks }, (_, i) => `Paragraph ${i} with a few words.`).join('\n\n')

interface NestedBlock {
  markdown: string
  children: NestedBlock[]
}
const depthOf = (blocks: NestedBlock[]): number => {
  let deepest = 0
  const stack: [NestedBlock, number][] = blocks.map((block) => [block, 1])
  while (stack.length > 0) {
    const [block, depth] = stack.pop()!
    deepest = Math.max(deepest, depth)
    for (const child of block.children) stack.push([child, depth + 1])
  }
  return deepest
}

describe('chaos: limits', () => {
  let app: TestApp
  const clients: Client[] = []
  const pools: WorkerPool[] = []
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
  })
  afterAll(async () => {
    for (const client of clients) client.destroy()
    for (const pool of pools) await pool.close()
    await app.close()
  })
  const pool = (options: ConstructorParameters<typeof WorkerPool>[1]) => {
    const created = new WorkerPool(app.ctx.log, options)
    pools.push(created)
    return created
  }
  const tooLarge = (promise: Promise<unknown>) =>
    expect(promise).rejects.toSatisfy((error) => error instanceof AppError && error.code === 'too_large')

  it('ends a worker that runs out of memory; only its task fails and the next one works', async () => {
    const small = pool({ size: 1, maxHeapMb: 32 })
    const huge = small.run({ kind: 'build', markdown: markdown(30_000) })
    const next = small.run({ kind: 'build', markdown: markdown(3) })
    await tooLarge(huge)
    expect((await small.run({ kind: 'blocks', state: await next })).blocks).toHaveLength(3)
  })

  it('ends a task that takes too long; tasks queued behind it continue on a new worker', async () => {
    // Above the start of a fresh worker (it loads the editor schema, about 0.8 s), below the slow task (about 3 s).
    const quick = pool({ size: 1, taskTimeoutMs: 1500 })
    // Warm up: the first task loads the editor schema, which is not what the limit is for.
    await quick.run({ kind: 'build', markdown: 'warm' })
    const slow = quick.run({ kind: 'build', markdown: markdown(49_000) })
    const queued = [1, 2, 3].map((n) => quick.run({ kind: 'build', markdown: markdown(n) }))
    await tooLarge(slow)
    for (const [index, state] of (await Promise.all(queued)).entries())
      expect(stateText(state)).toContain(`Paragraph ${index}`)
  })

  it('handles a page of 10,000 blocks comfortably with the default limits', async () => {
    const { owner, space } = await setup(app)
    const started = performance.now()
    const pageId = await createPage(app, space, { markdown: markdown(10_000) })
    const content = await owner.ok('GET', `/pages/${pageId}/content?format=blocks`)
    expect(content.blocks).toHaveLength(10_000)
    const token = await owner.token('write')
    const edit = await agent(app, token, 'POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'append', markdown: 'One more.' }],
    })
    expect(edit.status).toBe(200)
    // Generous for a loaded test machine; measured about 3 s for all three.
    expect(performance.now() - started).toBeLessThan(20_000)
  })

  it('refuses Markdown over the request limit and pages over the block limit with a clear error', async () => {
    const { owner, space } = await setup(app)
    const long = await owner.request('POST', '/pages', {
      spaceId: space,
      title: 'Long',
      markdown: 'x'.repeat(MAX_MARKDOWN_CHARS + 1),
    })
    expect(long.status).toBe(400)
    const many = await owner.request('POST', '/pages', {
      spaceId: space,
      title: 'Many',
      markdown: Array.from({ length: MAX_PAGE_BLOCKS + 1 }, () => 'a').join('\n\n'),
    })
    expect(many.status).toBe(413)
    expect(JSON.stringify(many.body)).toContain('at most 50,000 blocks')
  })

  it('drops unsafe addresses from block JSON and keeps the text, like Markdown', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('start') })
    const token = await owner.token('write')
    const edit = await agent(app, token, 'POST', `/pages/${pageId}/edits`, {
      operations: [
        {
          op: 'append',
          blocks: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'before ', styles: {} },
                { type: 'link', href: 'JaVaScRiPt:alert(1)', content: [{ type: 'text', text: 'click', styles: {} }] },
                { type: 'link', href: 'https://example.com/', content: [{ type: 'text', text: 'fine', styles: {} }] },
              ],
            },
            { type: 'image', props: { url: 'javascript:alert(2)', caption: 'picture' } },
          ],
        },
      ],
    })
    expect(edit.status).toBe(200)
    const content = await owner.ok('GET', `/pages/${pageId}/content?format=json`)
    const json = JSON.stringify(content.json)
    expect(json.toLowerCase()).not.toContain('javascript')
    expect(json).toContain('click')
    expect(json).toContain('https://example.com/')
    expect(json).toContain('picture')
  })

  it('refuses block JSON nested deeper than the API allows', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('start') })
    let deep: Record<string, unknown> = { type: 'paragraph', content: 'bottom' }
    for (let i = 0; i < MAX_BLOCK_DEPTH + 5; i++) deep = { type: 'paragraph', content: `level ${i}`, children: [deep] }
    const edit = await agent(app, await owner.token('write'), 'POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'append', blocks: [deep] }],
    })
    expect(edit.status).toBe(400)
    expect(JSON.stringify(edit.body)).toContain(`at most ${MAX_BLOCK_DEPTH} levels`)
  })

  it('keeps a live page with an unsafe link and too deep nesting readable, without the address', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('start') })
    const client = connect(app, pageId, { user: owner })
    clients.push(client)
    await client.synced
    const container = containers(client.fragment).get('p0')!
    client.doc.transact(() => {
      textOfBlock(container)!.insert(5, ' click', { link: { href: 'javascript:alert(1)' } })
      // A modified browser nests far deeper than the API allows.
      let inner: Y.XmlElement | null = null
      for (let level = MAX_BLOCK_DEPTH + 20; level >= 1; level--) {
        const block = new Y.XmlElement('blockContainer')
        block.setAttribute('id', `deep${level}`)
        const paragraph = new Y.XmlElement('paragraph')
        paragraph.insert(0, [new Y.XmlText(`deep ${level}`)])
        block.insert(0, inner ? [paragraph, inner] : [paragraph])
        const group = new Y.XmlElement('blockGroup')
        group.insert(0, [block])
        inner = group
      }
      container.insert(container.length, [inner!])
    })
    await until(() => !client.provider.hasUnsyncedChanges, 5000, 'sent')
    await (app.ctx.docs as Docs).flush(pageId)
    for (const format of ['blocks', 'markdown', 'json']) {
      const response = await owner.request('GET', `/pages/${pageId}/content?format=${format}`)
      expect({ format, status: response.status }).toEqual({ format, status: 200 })
      const body = JSON.stringify(response.body)
      expect(body.toLowerCase()).not.toContain('javascript')
      expect(body).toContain(`deep ${MAX_BLOCK_DEPTH + 20}`)
      expect(body).toContain('click')
      if (format === 'blocks')
        expect(depthOf((response.body as { blocks: NestedBlock[] }).blocks)).toBeLessThanOrEqual(MAX_BLOCK_DEPTH)
    }
    // The live document itself is not changed by reading: the text stays where it was typed.
    expect(plainText(client.fragment)).toContain(`deep ${MAX_BLOCK_DEPTH + 20}`)
  })
})
