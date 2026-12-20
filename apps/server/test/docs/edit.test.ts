import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { createTestApp, type TestApp } from '../harness.ts'
import {
  agent,
  connect,
  createPage,
  markdownOf,
  paragraphs,
  readBlocks,
  setup,
  textOf,
  typeInto,
  until,
} from './helpers.ts'

describe('docs edit', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
  })
  afterAll(() => app.close())

  const page = async (...texts: string[]) => {
    const env = await setup(app)
    const pageId = await createPage(app, env.space, { blocks: paragraphs(...texts) })
    return { ...env, pageId }
  }

  it('applies every kind of operation', async () => {
    const { owner, pageId } = await page('one', 'two', 'three')
    const result = await owner.ok('POST', `/pages/${pageId}/edits`, {
      operations: [
        { op: 'append', markdown: 'four' },
        { op: 'insert', after: null, blocks: [{ id: 'zero', type: 'heading', content: 'zero' }] },
        { op: 'insert', after: 'p0', markdown: 'one and a half' },
        { op: 'append', parentId: 'p1', blocks: [{ id: 'child', type: 'paragraph', content: 'child of two' }] },
        { op: 'set_props', blockId: 'zero', props: { level: 2 } },
        { op: 'replace_text', blockId: 'p2', find: 'thr', replace: 'THR' },
        { op: 'move', blockId: 'p0', after: 'p2' },
      ],
    })
    expect(result.blocks.map((b: { id: string }) => b.id)).toContain('child')
    const blocks = await readBlocks(owner, pageId)
    expect(markdownOf(blocks)).toEqual(['## zero', 'one and a half', 'two', 'THRee', 'one', 'four'])
    expect(blocks[2]!.children.map((b) => b.id)).toEqual(['child'])
    const moveIn = await owner.ok('POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'move', blockId: 'p0', after: null, parentId: 'p1' }],
    })
    expect(moveIn.blocks[0].id).toBe('p0')
    const after = await readBlocks(owner, pageId)
    expect(after[2]!.children.map((b) => b.id)).toEqual(['p0', 'child'])
  })

  it('replaces and deletes only with a current checksum, and applies nothing if one is stale', async () => {
    const { owner, pageId } = await page('alpha', 'beta', 'gamma')
    const blocks = await readBlocks(owner, pageId)
    const [a, b] = blocks
    await owner.ok('POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'replace_text', blockId: 'p1', find: 'beta', replace: 'BETA' }],
    })
    const refused = await owner.request('POST', `/pages/${pageId}/edits`, {
      operations: [
        { op: 'replace', blockId: 'p0', checksum: a!.checksum, markdown: 'ALPHA' },
        { op: 'delete', blockId: 'p1', checksum: b!.checksum },
      ],
    })
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('stale_block')
    expect(refused.body.error.details.stale).toEqual([
      { blockId: 'p1', current: expect.objectContaining({ id: 'p1', markdown: 'BETA\n' }) },
    ])
    expect(markdownOf(await readBlocks(owner, pageId))).toEqual(['alpha', 'BETA', 'gamma'])
    const fresh = await readBlocks(owner, pageId)
    const ok = await owner.ok('POST', `/pages/${pageId}/edits`, {
      operations: [
        { op: 'replace', blockId: 'p0', checksum: fresh[0]!.checksum, markdown: 'ALPHA\n\nalpha two' },
        { op: 'delete', blockId: 'p1', checksum: fresh[1]!.checksum },
      ],
    })
    expect(ok.blocks[0].id).toBe('p0')
    expect(markdownOf(await readBlocks(owner, pageId))).toEqual(['ALPHA', 'alpha two', 'gamma'])
    const gone = await owner.request('POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'delete', blockId: 'p1', checksum: fresh[1]!.checksum }],
    })
    expect(gone.body.error.details.stale).toEqual([{ blockId: 'p1', current: null }])
  })

  it('refuses replace_text without exactly one match, and is atomic', async () => {
    const { owner, pageId } = await page('na na', 'batman')
    const none = await owner.request('POST', `/pages/${pageId}/edits`, {
      operations: [
        { op: 'append', markdown: 'must not appear' },
        { op: 'replace_text', blockId: 'p1', find: 'robin', replace: 'x' },
      ],
    })
    expect(none.body.error.code).toBe('stale_block')
    const several = await owner.request('POST', `/pages/${pageId}/edits`, {
      operations: [
        { op: 'append', markdown: 'must not appear' },
        { op: 'replace_text', blockId: 'p0', find: 'na', replace: 'x' },
      ],
    })
    expect(several.status).toBe(400)
    expect(markdownOf(await readBlocks(owner, pageId))).toEqual(['na na', 'batman'])
  })

  it('refuses unknown block types, properties, reused ids and unknown blocks', async () => {
    const { owner, pageId } = await page('x')
    const cases = [
      [{ op: 'append', blocks: [{ type: 'nope' }] }],
      [{ op: 'append', blocks: [{ type: 'paragraph', props: { nope: 1 } }] }],
      [{ op: 'append', blocks: [{ type: 'heading', props: { level: 'big' } }] }],
      [{ op: 'append', blocks: [{ id: 'p0', type: 'paragraph' }] }],
      [{ op: 'append', blocks: [{ id: 'dup' }, { id: 'dup' }] }],
      [{ op: 'set_props', blockId: 'p0', props: { level: 2 } }],
      [{ op: 'insert', after: 'missing', markdown: 'x' }],
      [{ op: 'move', blockId: 'p0', after: 'p0' }],
      [{ op: 'append', markdown: 'x', blocks: [] }],
    ]
    for (const operations of cases) {
      const reply = await owner.request('POST', `/pages/${pageId}/edits`, { operations })
      expect(reply.status, JSON.stringify(operations)).toBe(400)
    }
    expect(markdownOf(await readBlocks(owner, pageId))).toEqual(['x'])
  })

  it('needs the edit role and hides pages without access', async () => {
    const { pageId, grant } = await page('x')
    const viewer = await app.user('Viewer')
    await grant(viewer, 'view')
    const stranger = await app.user('Stranger')
    const op = { operations: [{ op: 'append', markdown: 'y' }] }
    expect((await viewer.request('POST', `/pages/${pageId}/edits`, op)).status).toBe(403)
    expect((await stranger.request('POST', `/pages/${pageId}/edits`, op)).status).toBe(404)
    expect((await stranger.request('GET', `/pages/${pageId}/content`)).status).toBe(404)
    const token = await viewer.token('read')
    expect((await agent(app, token, 'GET', `/pages/${pageId}/content?format=markdown`)).status).toBe(200)
  })

  it('shows an edit to open editors at once, as a small change that merges with typing', async () => {
    const { owner, pageId } = await page('typing here', 'other')
    const client = connect(app, pageId, { user: owner })
    await client.synced
    const sizes: number[] = []
    client.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === client.provider) sizes.push(update.length)
    })
    const typing = (async () => {
      for (let i = 0; i < 20; i++) {
        typeInto(client, 0, `t${i} `)
        await new Promise((r) => setTimeout(r, 5))
      }
    })()
    await owner.ok('POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'replace_text', blockId: 'p0', find: 'here', replace: 'HERE' }],
    })
    await typing
    await until(() => textOf(client.fragment).includes('HERE'), 5000, 'edit to arrive')
    await until(async () => {
      const md = markdownOf(await readBlocks(owner, pageId))
      return md[0]!.includes('t19') && md[0]!.endsWith('typing HERE')
    })
    expect(Math.min(...sizes)).toBeLessThan(200)
    client.destroy()
  })

  it('appends to an empty page without taking away the line in which a person starts to type', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space)
    const client = connect(app, pageId, { user: owner })
    await client.synced
    const line = (client.fragment.get(0) as Y.XmlElement).get(0) as Y.XmlElement
    const content = line.get(0) as Y.XmlElement
    const edits = ['first', 'second'].map((markdown) =>
      owner.ok('POST', `/pages/${pageId}/edits`, { operations: [{ op: 'append', markdown }] }),
    )
    content.insert(0, [new Y.XmlText('typed')])
    await Promise.all(edits)
    const texts = async () => markdownOf(await readBlocks(owner, pageId))
    await until(async () => (await texts()).includes('typed'), 5000, 'typing to arrive')
    expect((await texts()).sort()).toEqual(['first', 'second', 'typed'])
    await until(() => textOf(client.fragment).includes('second'), 5000, 'edits to arrive')
    client.destroy()

    // Without anybody on the page, its empty line makes way.
    const other = await createPage(app, space)
    await owner.ok('POST', `/pages/${other}/edits`, { operations: [{ op: 'append', markdown: 'only' }] })
    expect(markdownOf(await readBlocks(owner, other))).toEqual(['only'])
  })

  it('lets several agents fill different cells of a table at once', async () => {
    const { owner, space } = await setup(app)
    const rows = Array.from({ length: 8 }, (_, i) => `| r${i} |  |`).join('\n')
    const pageId = await createPage(app, space, { markdown: `| Name | State |\n| --- | --- |\n${rows}` })
    const [table] = await readBlocks(owner, pageId)
    const fill = (row: string, markdown: string) =>
      owner.request('POST', `/pages/${pageId}/edits`, {
        operations: [{ op: 'set_cell', blockId: table!.id, row, column: 'State', markdown }],
      })
    const replies = await Promise.all(Array.from({ length: 8 }, (_, i) => fill(`r${i}`, `done ${i}`)))
    expect(replies.map(({ status }) => status)).toEqual(replies.map(() => 200))
    const { markdown } = (await readBlocks(owner, pageId))[0]!
    for (let i = 0; i < 8; i++) expect(markdown).toContain(`| r${i} | done ${i} |`)
    // Two agents want the same cell: the second one sees what is there.
    const refused = await fill('r3', 'other')
    expect(refused.status).toBe(409)
    expect(refused.body.error.details).toMatchObject({ reason: 'text', markdown: expect.stringContaining('done 3') })
  })

  it('keeps comment marks through edits and ignores them in checksums', async () => {
    const { owner, pageId } = await page('Hello commented world', 'second')
    const before = await readBlocks(owner, pageId)
    const marked = await app.ctx.docs.markComment(pageId, '00000000-0000-7000-8000-000000000001', 'p0', {
      text: 'commented',
      occurrence: 0,
    })
    expect(marked).toBe('commented')
    expect(
      await app.ctx.docs.markComment(pageId, '00000000-0000-7000-8000-000000000002', 'p0', {
        text: 'zzz',
        occurrence: 0,
      }),
    ).toBeNull()
    const after = await readBlocks(owner, pageId)
    expect(after[0]!.checksum).toBe(before[0]!.checksum)
    await owner.ok('POST', `/pages/${pageId}/edits`, {
      operations: [
        { op: 'replace_text', blockId: 'p0', find: 'Hello', replace: 'Hi' },
        { op: 'set_props', blockId: 'p0', props: { textAlignment: 'center' } },
        { op: 'move', blockId: 'p0', after: 'p1' },
      ],
    })
    const client = connect(app, pageId, { user: owner })
    await client.synced
    expect(client.fragment.toString()).toMatch(/comment.*00000000-0000-7000-8000-000000000001/)
    client.destroy()
    await app.ctx.docs.unmarkComment(pageId, '00000000-0000-7000-8000-000000000001')
    const again = connect(app, pageId, { user: owner })
    await again.synced
    expect(again.fragment.toString()).not.toContain('00000000-0000-7000-8000-000000000001')
    again.destroy()
  })

  it('keeps a version of the page that an agent moves blocks out of, with what was typed until then', async () => {
    const { owner, space, pageId: from } = await page('stay', 'stay too', 'also stay', 'go')
    const to = await createPage(app, space, { blocks: [{ id: 'other', type: 'paragraph', content: 'target' }] })
    const token = await owner.token()
    const versions = async (id: string) => {
      const { items } = await owner.ok('GET', `/pages/${id}/versions`)
      const contents: { kind: string; markdown: string }[] = []
      for (const { id: version, kind } of items)
        contents.push({
          kind,
          markdown: (await owner.ok('GET', `/versions/${version}/content?format=markdown`)).markdown,
        })
      return contents
    }
    const move = (blockIds: string[]) =>
      agent(app, token, 'POST', `/pages/${from}/move-blocks`, { blockIds, targetPageId: to })

    // People type in both pages; nothing of it is stored yet when the agent comes.
    const clients = [from, to].map((id) => connect(app, id, { user: owner }))
    await Promise.all(clients.map((client) => client.synced))
    typeInto(clients[0]!, 0, 'typed in source, ')
    typeInto(clients[1]!, 0, 'typed in target, ')
    for (const id of [from, to])
      await until(async () => markdownOf(await readBlocks(owner, id))[0]!.startsWith('typed'), 5000, 'typing to arrive')

    // A refused move leaves no version.
    expect((await move(['p3', 'missing'])).status).toBe(400)
    expect(await versions(from)).toEqual([])

    expect((await move(['p3'])).status).toBe(200)
    expect(await versions(from)).toEqual([
      { kind: 'before_agent', markdown: expect.stringMatching(/typed in source, stay.*\bgo\b/s) },
    ])
    // The target page only got something new: nothing of it needs to be recoverable.
    expect(await versions(to)).toEqual([])
    expect(markdownOf(await readBlocks(owner, to))).toEqual(['typed in target, target', 'go'])
    for (const client of clients) client.destroy()

    // Half of the page goes: a large change, so the source gets a version again.
    expect((await move(['p1', 'p2'])).status).toBe(200)
    expect((await versions(from)).map((v) => v.kind)).toEqual(['before_agent', 'before_agent'])
    expect((await versions(from))[0]!.markdown).not.toMatch(/\bgo\b/)
    expect((await versions(from))[0]!.markdown).toContain('also stay')
    expect(await versions(to)).toEqual([])
  })

  it('keeps no version when a person moves blocks', async () => {
    const { owner, space, pageId: from } = await page('stay', 'go')
    const to = await createPage(app, space, { blocks: [{ id: 'other', type: 'paragraph', content: 'target' }] })
    await owner.ok('POST', `/pages/${from}/move-blocks`, { blockIds: ['p1'], targetPageId: to })
    for (const id of [from, to]) expect((await owner.ok('GET', `/pages/${id}/versions`)).items).toEqual([])
  })

  it('refuses edits beyond the document size limit', async () => {
    const small = await createTestApp({ config: { MAX_DOCUMENT_MB: '1' } })
    try {
      const { owner, space } = await setup(small)
      const pageId = await createPage(small, space, { blocks: paragraphs('x') })
      const big = 'x'.repeat(600_000)
      expect(
        (await owner.request('POST', `/pages/${pageId}/edits`, { operations: [{ op: 'append', markdown: big }] }))
          .status,
      ).toBe(200)
      const refused = await owner.request('POST', `/pages/${pageId}/edits`, {
        operations: [{ op: 'append', markdown: big }],
      })
      expect(refused.status).toBe(413)
    } finally {
      await small.close()
    }
  })
})
