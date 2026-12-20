import type { BlockOperation } from '@twigpage/schema/api'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { agent, connect, createPage, paragraphs, readBlocks, setup, typeInto, until } from './helpers.ts'

/**
 * Versions before changes by agents: nothing a person wrote may become unrecoverable, and agents that work on a page
 * must not fill its history with versions that hold nothing new.
 */

const seed = Number(process.env['FC_SEED'] ?? Date.now() % 2 ** 31)
console.log(`docs agent versions seed: ${seed} (repeat with FC_SEED=${seed})`)

describe('versions before agent edits', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
  })
  afterAll(() => app.close())

  const versions = async (user: TestUser, pageId: string): Promise<{ kind: string; markdown: string }[]> => {
    const { items } = await user.ok('GET', `/pages/${pageId}/versions`)
    return Promise.all(
      items.map(async ({ id, kind }: { id: string; kind: string }) => ({
        kind,
        markdown: (await user.ok('GET', `/versions/${id}/content?format=markdown`)).markdown,
      })),
    )
  }

  /** Enough other blocks that a change of one or two is not a large one. */
  const others = ['other one', 'other two', 'other three', 'other four', 'other five', 'other six']

  async function page(...texts: string[]) {
    const { owner, space } = await setup(app)
    const token = await owner.token()
    const pageId = await createPage(app, space, { blocks: paragraphs(...texts) })
    return tools(owner, token, pageId, space)
  }

  function tools(owner: TestUser, token: string, pageId: string, space: string) {
    const blocks = () => readBlocks(owner, pageId)
    return {
      owner,
      token,
      pageId,
      space,
      blocks,
      versions: () => versions(owner, pageId),
      async ref(text: string) {
        const block = (await blocks()).find(({ markdown }) => markdown.includes(text))
        if (!block) throw new Error(`No block with "${text}"`)
        return { blockId: block.id, checksum: block.checksum }
      },
      async byAgent(...operations: BlockOperation[]) {
        const { status, body } = await agent(app, token, 'POST', `/pages/${pageId}/edits`, { operations })
        expect(status, JSON.stringify(body)).toBe(200)
      },
      byPerson: (...operations: BlockOperation[]) => owner.ok('POST', `/pages/${pageId}/edits`, { operations }),
      async person() {
        const client = connect(app, pageId, { user: owner })
        await client.synced
        return {
          async types(block: number, text: string) {
            expect(typeInto(client, block, text)).toBe(true)
            await until(async () => (await blocks()).some(({ markdown }) => markdown.includes(text.trim())))
          },
          leave: () => client.destroy(),
        }
      },
    }
  }

  it('keeps none for what only adds, moves or changes how something looks', async () => {
    const { byPerson, byAgent, versions } = await page('one', ...others)
    await byPerson({ op: 'append', markdown: 'by a person' })
    await byAgent({ op: 'append', markdown: 'added' }, { op: 'insert', after: 'p0', markdown: 'inserted' })
    await byAgent({ op: 'replace_text', blockId: 'p0', find: 'one', replace: 'one and more' })
    await byAgent(
      { op: 'move', blockId: 'p0', after: 'p3' },
      { op: 'set_props', blockId: 'p1', props: { background: 'red' } },
    )
    expect(await versions()).toEqual([])
  })

  it('keeps one when text of a person goes that no version has, and not again for what that version has', async () => {
    const { byPerson, byAgent, versions, ref } = await page('one', ...others)
    await byPerson({ op: 'append', markdown: 'by a person' })
    await byAgent({ op: 'delete', ...(await ref('by a person')) })
    expect(await versions()).toEqual([{ kind: 'before_agent', markdown: expect.stringContaining('by a person') }])
    // A person goes on elsewhere. What the agent changes now is in the version as it is.
    await byPerson({ op: 'append', markdown: 'later' })
    await byAgent({ op: 'replace', ...(await ref('one')), markdown: 'ONE' })
    expect(await versions()).toHaveLength(1)
    await byAgent({ op: 'replace_text', blockId: (await ref('later')).blockId, find: 'later', replace: 'sooner' })
    expect(await versions()).toEqual([
      { kind: 'before_agent', markdown: expect.stringMatching(/ONE.*later/s) },
      { kind: 'before_agent', markdown: expect.stringContaining('by a person') },
    ])
  })

  it('keeps none while an agent rewrites its own text next to a person who types', async () => {
    const { person, byAgent, versions, ref } = await page('one', ...others)
    const { types, leave } = await person()
    await byAgent({ op: 'append', markdown: 'draft 0' })
    for (let round = 0; round < 4; round++) {
      await types(0, `typed${round} `)
      await byAgent({ op: 'replace', ...(await ref(`draft ${round}`)), markdown: `draft ${round + 1}` })
    }
    expect(await versions()).toEqual([])
    // Now the person writes into that text, and the agent overwrites it without having to notice.
    await types(others.length + 1, 'mine ')
    await byAgent({ op: 'replace', ...(await ref('mine draft 4')), markdown: 'draft 5' })
    expect(await versions()).toEqual([{ kind: 'before_agent', markdown: expect.stringContaining('mine draft 4') }])
    leave()
  })

  it('keeps one before a large change, also of text by agents, but not of a page that did not change since', async () => {
    const { byAgent, versions, blocks } = await page('a', 'b', 'c', 'd', 'e', 'f')
    await byAgent({ op: 'append', markdown: 'bot' })
    const half = async () =>
      (await blocks()).slice(0, 3).map(({ id, checksum }) => ({ op: 'delete', blockId: id, checksum }) as const)
    await byAgent(...(await half()))
    expect(await versions()).toEqual([{ kind: 'before_agent', markdown: expect.stringMatching(/a.*f.*bot/s) }])
    await byAgent(...(await half()))
    expect((await versions()).map(({ kind }) => kind)).toEqual(['before_agent', 'before_agent'])
  })

  it('does not keep what agents wrote into their own page', async () => {
    const { owner, space } = await setup(app)
    const token = await owner.token()
    const markdown = ['draft', ...others].join('\n\n')
    const created = await agent<{ id: string }>(app, token, 'POST', '/pages', {
      spaceId: space,
      title: 'Bot',
      markdown,
    })
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300)
    const { byAgent, byPerson, versions, ref } = tools(owner, token, created.body.id, space)
    await byAgent({ op: 'replace', ...(await ref('draft')), markdown: 'final' })
    expect(await versions()).toEqual([])
    await byPerson({ op: 'replace', ...(await ref('final')), markdown: 'corrected by a person' })
    await byAgent({ op: 'replace', ...(await ref('corrected')), markdown: 'final' })
    expect(await versions()).toEqual([
      { kind: 'before_agent', markdown: expect.stringContaining('corrected by a person') },
    ])
  })

  it('whatever agents do, every word of a person is on the page or in a version (random)', async () => {
    const step = fc.record({
      types: fc.boolean(),
      block: fc.nat(20),
      kind: fc.constantFrom('replace', 'delete', 'replace_text', 'append', 'extend', 'move_away'),
    })
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 10, maxLength: 25 }), async (steps) => {
        const { owner, token, space, pageId, person, byAgent, blocks, versions: history } = await page(...others)
        const away = await createPage(app, space, { blocks: [{ id: 'away', type: 'paragraph', content: 'away' }] })
        const { types, leave } = await person()
        const words: string[] = []
        try {
          for (const [n, { types: first, block, kind }] of steps.entries()) {
            const before = await blocks()
            if (first) {
              words.push(`word${n}x`)
              const texts = before.flatMap(({ markdown }, index) => (markdown.trim() ? [index] : []))
              await types(texts[block % texts.length]!, `word${n}x `)
            }
            const now = await blocks()
            const { id: blockId, checksum, markdown } = now[block % now.length]!
            const [start] = markdown.trim().split(' ')
            if (kind === 'move_away' && now.length > 3) {
              const reply = await agent(app, token, 'POST', `/pages/${pageId}/move-blocks`, {
                blockIds: [blockId],
                targetPageId: away,
              })
              expect(reply.status).toBe(200)
            } else if (kind === 'delete' && now.length > 3) await byAgent({ op: 'delete', blockId, checksum })
            else if (kind === 'replace') await byAgent({ op: 'replace', blockId, checksum, markdown: `agent ${n}` })
            else if (kind === 'extend') {
              const text = `${markdown.trim()} agent${n}`
              await byAgent({ op: 'replace', blockId, checksum, markdown: text })
            } else if (kind === 'replace_text' && start && markdown.split(start).length === 2)
              await byAgent({ op: 'replace_text', blockId, find: start, replace: `agent${n}` })
            else await byAgent({ op: 'append', markdown: `agent ${n}` })
          }
          const texts = [
            ...(await blocks()),
            ...(await readBlocks(owner, away)),
            ...(await history()),
            ...(await versions(owner, away)),
          ].map(({ markdown }) => markdown)
          for (const word of words)
            expect(
              texts.some((text) => text.includes(word)),
              word,
            ).toBe(true)
        } finally {
          leave()
        }
      }),
      { numRuns: 8, seed, endOnFailure: true },
    )
  }, 180_000)
})
