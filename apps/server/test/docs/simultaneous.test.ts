import { SCHEMA_VERSION } from '@twigpage/schema/editor'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import type { Docs } from '../../src/docs/service.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { agent, connect, createPage, dragBlock, setup, typeInBlock, until } from './helpers.ts'

/**
 * A server change is computed from a copy of the page and stored before it is shown. Here people type at every moment
 * in between, also into what the change deletes or moves, and also in a second server process. No word of theirs may
 * disappear without a trace: in the end it is on a page or in a version.
 */

const seed = Number(process.env['FC_SEED'] ?? Date.now() % 2 ** 31)
console.log(`docs simultaneous seed: ${seed} (repeat with FC_SEED=${seed})`)

const docsOf = (app: TestApp) => app.ctx.docs as Docs

/** Types at the end of a block, in the document as the server has it: like a key press that arrived just now. */
function types(app: TestApp, user: TestUser, pageId: string, blockId: string, text: string): boolean {
  const doc = docsOf(app).live.open(pageId)
  if (!doc) return false
  const origin = { source: 'local', context: { actor: user.actor } }
  let isThere = false
  doc.transact(() => {
    isThere = typeInBlock({ doc, fragment: doc.getXmlFragment('document') }, blockId, text)
  }, origin)
  return isThere
}

type Step = 'computed' | 'stored' | 'committed'

/**
 * Calls `at` whenever a change could be overtaken: after each task of a worker, at the end of each transaction, and
 * right after its commit. Returns a function that ends this.
 */
function onSteps(app: TestApp, act: (step: Step, task?: string) => void): () => void {
  type Transaction = (actor: unknown, fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>
  const ctx = app.ctx as unknown as { transaction: Transaction }
  const { pool } = docsOf(app)
  const run = pool.run
  const transaction = ctx.transaction
  // Work that has begun may end after `stop`.
  let isOn = true
  const at: typeof act = (step, task) => {
    if (isOn) act(step, task)
  }
  pool.run = (async (task: { kind: string }) => {
    const result = await run.call(pool, task as never)
    at('computed', task.kind)
    return result
  }) as typeof pool.run
  ctx.transaction = async (actor, fn) => {
    const result = await transaction.call(ctx, actor, async (tx) => {
      const value = await fn(tx)
      at('stored')
      return value
    })
    at('committed')
    return result
  }
  return () => {
    isOn = false
    pool.run = run
    ctx.transaction = transaction
  }
}

const TEXTS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven']
const BLOCKS: object[] = [
  ...TEXTS.map((content, index) => ({ id: `p${index}`, type: 'paragraph', content })),
  { id: 'h', type: 'heading', content: 'heading' },
  { id: 'i', type: 'bulletListItem', content: 'item', children: [{ id: 'n', type: 'paragraph', content: 'nested' }] },
]

describe('people type while a server change is on its way', () => {
  let app: TestApp
  let second: TestApp
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
    second = await app.restart()
  })
  afterAll(() => app.close())

  const versions = async (user: TestUser, pageId: string): Promise<string[]> => {
    const { items } = await user.ok('GET', `/pages/${pageId}/versions`)
    return Promise.all(
      items.map(
        async ({ id }: { id: string }) =>
          (await user.ok('GET', `/versions/${id}/content?format=markdown`)).markdown as string,
      ),
    )
  }

  const stored = async (pageId: string): Promise<Uint8Array> => {
    const row = await app.ctx.db
      .selectFrom('page_docs')
      .select('ydoc')
      .where('page_id', '=', pageId)
      .executeTakeFirstOrThrow()
    return new Uint8Array(row.ydoc)
  }

  /** A page that a person has open in each of the given processes. */
  async function page(...apps: TestApp[]) {
    const { owner, space } = await setup(app)
    const token = await owner.token()
    const pageId = await createPage(app, space, { blocks: BLOCKS as never })
    const clients = apps.map((one) => connect({ ...app, url: one.url }, pageId, { user: owner }))
    await Promise.all(clients.map((client) => client.synced))
    return {
      owner,
      space,
      token,
      pageId,
      clients,
      async ref(blockId: string, at = app) {
        const content = await docsOf(at).read(owner.actor, pageId, 'blocks')
        const { checksum } = content.blocks!.find(({ id }) => id === blockId)!
        return { blockId, checksum }
      },
      edit: (operation: unknown, at = app) =>
        agent<{ error: { code: string } }>(at, token, 'POST', `/pages/${pageId}/edits`, { operations: [operation] }),
      markdown: async () => (await owner.ok('GET', `/pages/${pageId}/content?format=markdown`)).markdown as string,
      versions: () => versions(owner, pageId),
      leave: () => {
        for (const client of clients) client.destroy()
      },
    }
  }

  const once = (at: () => void) => {
    let isDone = false
    return () => {
      if (isDone) return
      isDone = true
      at()
    }
  }

  const DELETE = { op: 'delete' }
  const HEADING = { op: 'replace', markdown: '# Now a heading' }
  /** Tasks of an edit: the change itself, and the search text of what it stores. */
  const TASKS = ['edit', 'derive']
  it.each([
    ['delete', DELETE],
    ['replace by another type', HEADING],
  ])('%s is refused when the block changed after it was computed', async (_, operation) => {
    for (const during of TASKS) {
      const { owner, pageId, ref, edit, markdown, leave } = await page(app)
      const typing = once(() => types(app, owner, pageId, 'p0', ' IMPORTANT'))
      const op = { ...operation, ...(await ref('p0')) }
      const stop = onSteps(app, (_step, task) => (task === during ? typing() : null))
      const { status, body } = await edit(op).finally(stop)
      expect({ during, status, code: body.error?.code }).toEqual({ during, status: 409, code: 'stale_block' })
      expect(await markdown()).toContain('one IMPORTANT')
      leave()
    }
  })

  it('a move takes along what is typed into the block until it is stored', async () => {
    for (const during of TASKS) {
      const { owner, pageId, edit, markdown, versions, leave } = await page(app)
      const typing = once(() => types(app, owner, pageId, 'p0', ' IMPORTANT'))
      const stop = onSteps(app, (_step, task) => (task === during ? typing() : null))
      expect((await edit({ op: 'move', blockId: 'p0', after: 'p3' }).finally(stop)).status).toBe(200)
      expect(await markdown()).toMatch(/four\s+one IMPORTANT\s+five/)
      expect(await versions()).toEqual([])
      leave()
    }
  })

  it('a version keeps what arrives in the last moment, when the change is stored already', async () => {
    for (const last of ['stored', 'committed'] as const) {
      const { owner, pageId, ref, edit, markdown, versions, leave } = await page(app)
      const operation = { ...DELETE, ...(await ref('p0')) }
      await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'before' })
      const typing = once(() => types(app, owner, pageId, 'p0', ' IMPORTANT'))
      const stop = onSteps(app, (step) => (step === last ? typing() : null))
      expect((await edit(operation).finally(stop)).status).toBe(200)
      expect(await markdown()).not.toContain('one')
      const [newest, ...older] = await versions()
      expect({ newest, older }).toMatchObject({
        newest: expect.stringMatching(/nested\s+IMPORTANT\s*$/),
        older: [expect.stringContaining('one')],
      })
      leave()
    }
  })

  it('gets done while somebody never stops typing in the block it moves, and keeps every word', async () => {
    const { owner, pageId, edit, markdown, versions, leave } = await page(app)
    const words: string[] = []
    const stop = onSteps(app, () => {
      const word = `w${words.length}x`
      if (types(app, owner, pageId, 'p0', ` ${word}`)) words.push(word)
    })
    expect((await edit({ op: 'move', blockId: 'p0', after: 'p3' }).finally(stop)).status).toBe(200)
    const texts = [await markdown(), ...(await versions())]
    expect(words.length).toBeGreaterThan(5)
    for (const word of words)
      expect(
        texts.some((text) => text.includes(word)),
        word,
      ).toBe(true)
    expect(texts[0]).toMatch(/four\s+one/)
    leave()
  })

  it('is computed once while people type elsewhere on the page', async () => {
    const { owner, pageId, ref, edit, markdown, leave } = await page(app)
    const operation = { ...DELETE, ...(await ref('p0')) }
    let computed = 0
    let typed = 0
    const stop = onSteps(app, (_, task) => {
      if (task === 'edit') computed++
      types(app, owner, pageId, 'p1', ` t${typed++}`)
    })
    expect((await edit(operation).finally(stop)).status).toBe(200)
    expect(computed).toBe(1)
    const text = await markdown()
    expect(text).not.toContain('one')
    expect(text).toContain(`t${typed - 1}`)
    leave()
  })

  it('content does not go into a block that somebody deletes at that moment', async () => {
    const { owner, pageId, edit, leave } = await page(app)
    const remove = once(() => {
      const document = docsOf(app).live.open(pageId)!
      const group = document.getXmlFragment('document').get(0) as Y.XmlElement
      const index = group.toArray().findIndex((node) => (node as Y.XmlElement).getAttribute('id') === 'i')
      document.transact(() => group.delete(index), { source: 'local', context: { actor: owner.actor } })
    })
    const stop = onSteps(app, (_, task) => (task === 'edit' ? remove() : null))
    const { status, body } = await edit({ op: 'append', parentId: 'i', markdown: 'lost' }).finally(stop)
    expect(status).toBe(400)
    expect(JSON.stringify(body)).toContain('does not exist')
    leave()
  })

  it('moving blocks to another page and restoring a version lose nothing either', async () => {
    const { owner, space, token, pageId, markdown, versions: kept, leave } = await page(app)
    const target = await createPage(app, space, { blocks: [{ id: 'other', type: 'paragraph', content: 'target' }] })
    const during = async (action: () => Promise<unknown>, text: string, blockId: string) => {
      const stop = onSteps(app, once(() => types(app, owner, pageId, blockId, text)) as never)
      await action().finally(stop)
    }
    const { id } = await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'start' })
    const body = { blockIds: ['p0', 'i'], targetPageId: target }
    await during(() => agent(app, token, 'POST', `/pages/${pageId}/move-blocks`, body), ' NESTED', 'n')
    expect((await owner.ok('GET', `/pages/${target}/content?format=markdown`)).markdown).toContain('nested NESTED')
    await owner.ok('POST', `/pages/${pageId}/edits`, { operations: [{ op: 'append', blocks: [{ id: 'new' }] }] })
    await during(() => owner.ok('POST', `/versions/${id}/restore`), 'INTO NEW', 'new')
    expect([await markdown(), ...(await kept())].join()).toContain('INTO NEW')
    leave()
  })

  it('a restore keeps the page before it in one version, also if it has to be computed again', async () => {
    const { owner, pageId, versions, leave } = await page(app)
    const { id } = await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'start' })
    await owner.ok('POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'append', blocks: [{ id: 'new', content: 'new' }] }],
    })
    let isRestored = false
    const typing = once(() => types(app, owner, pageId, 'new', ' IMPORTANT'))
    const stop = onSteps(app, (_, task) => {
      isRestored ||= task === 'restore'
      if (isRestored && task === 'derive') typing()
    })
    await owner.ok('POST', `/versions/${id}/restore`).finally(stop)
    const { items } = await owner.ok('GET', `/pages/${pageId}/versions`)
    expect(items.map(({ kind }: { kind: string }) => kind)).toEqual(['before_restore', 'named'])
    expect((await versions())[0]).toContain('new IMPORTANT')
    expect(items[0].authors).toHaveLength(1)
    leave()
  })

  it('a block that a person moves while a move of it is being stored is there once, with every word', async () => {
    const { owner, pageId, clients, edit, versions, leave } = await page(app)
    const sent: Uint8Array[] = []
    const doc = new Y.Doc()
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(clients[0]!.doc))
    doc.on('update', (update: Uint8Array) => sent.push(update))
    const person = { doc, fragment: doc.getXmlFragment('document') }
    typeInBlock(person, 'p0', ' IMPORTANT')
    dragBlock(person, 'p0', 6)
    typeInBlock(person, 'p0', ' AFTER')
    const moves = once(() => {
      const document = docsOf(app).live.open(pageId)!
      for (const update of sent) docsOf(app).live.receive(document, document.getConnections()[0]!, update, true)
    })
    const stop = onSteps(app, (step) => (step === 'committed' ? moves() : null))
    expect((await edit({ op: 'move', blockId: 'p0', after: 'p3' }).finally(stop)).status).toBe(200)
    const { blocks } = await owner.ok('GET', `/pages/${pageId}/content?format=blocks`)
    const texts = blocks.map(({ markdown }: { markdown: string }) => markdown.trim())
    expect(texts.filter((text: string) => text.startsWith('one'))).toEqual(['one IMPORTANT AFTER'])
    expect(blocks).toHaveLength(BLOCKS.length)
    expect(await versions()).toEqual([])
    leave()
  })

  it('the next edit gives a block of its own id to a copy that stays because both have something of their own', async () => {
    const { owner, pageId, clients, edit, markdown, leave } = await page(app)
    const [client] = clients
    const second = clients[0]!.doc.getXmlFragment('document').get(0) as Y.XmlElement
    const copy = (second.get(0) as Y.XmlElement).clone()
    client!.doc.transact(() => {
      second.insert(3, [copy])
      const text = (copy.get(0) as Y.XmlElement).get(0) as Y.XmlText
      text.insert(3, ' copied')
      typeInBlock(client!, 'p0', ' original')
    })
    await until(async () => (await markdown()).includes('original'))
    expect((await edit({ op: 'append', markdown: 'next' })).status).toBe(200)
    const { blocks } = await owner.ok('GET', `/pages/${pageId}/content?format=blocks`)
    const ids = blocks.map(({ id }: { id: string }) => id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(await markdown()).toMatch(/one original.*one copied.*next/s)
    leave()
  })

  describe('with two server processes', () => {
    it('conflicts with the other process do not use up the attempts for people who type', async () => {
      const { owner, pageId, ref, edit, markdown, leave } = await page(app, second)
      const operation = { ...DELETE, ...(await ref('p0')) }
      const { pool } = docsOf(app)
      const run = pool.run
      let stored = 0
      let computed = 0
      pool.run = (async (task: { kind: string }) => {
        const result = await run.call(pool, task as never)
        if (task.kind === 'edit' && ++computed === 3) types(app, owner, pageId, 'p0', ' IMPORTANT')
        if (task.kind === 'derive' && stored < 2) {
          stored++
          types(second, owner, pageId, 'p5', ' elsewhere')
          await second.ctx.docs.flush(pageId)
        }
        return result
      }) as typeof run
      const { status } = await edit(operation).finally(() => {
        pool.run = run
      })
      expect({ status, computed }).toEqual({ status: 409, computed: 4 })
      expect(await markdown()).toContain('one IMPORTANT')
      leave()
    })

    it('a restore that gives up leaves no version behind', async () => {
      const { owner, pageId, versions, leave } = await page(app, second)
      const { id } = await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'start' })
      types(app, owner, pageId, 'p0', ' more')
      await app.ctx.docs.flush(pageId)
      const { pool } = docsOf(app)
      const run = pool.run
      pool.run = (async (task: { kind: string }) => {
        const result = await run.call(pool, task as never)
        if (task.kind === 'derive') {
          types(second, owner, pageId, 'p5', ' elsewhere')
          await second.ctx.docs.flush(pageId)
        }
        return result
      }) as typeof run
      const { status } = await owner.request('POST', `/versions/${id}/restore`).finally(() => {
        pool.run = run
      })
      expect(status).toBe(409)
      expect(await versions()).toHaveLength(1)
      leave()
    })

    it('a process does not merge content of a newer schema', async () => {
      const { owner, pageId, leave } = await page(app, second)
      const newer = new Y.Doc()
      const row = { state: await stored(pageId) }
      Y.applyUpdate(newer, row.state)
      const group = newer.getXmlFragment('document').get(0) as Y.XmlElement
      const block = new Y.XmlElement('blockContainer')
      block.setAttribute('id', 'future')
      block.insert(0, [new Y.XmlElement('blockOfTheFuture')])
      group.insert(1, [block])
      await app.ctx.db
        .updateTable('page_docs')
        .set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(newer)), revision: 2, schema_version: SCHEMA_VERSION + 1 })
        .where('page_id', '=', pageId)
        .execute()
      types(app, owner, pageId, 'p0', ' old process')
      await app.ctx.docs.flush(pageId).catch(() => {})
      await app.ctx.docs.flush(pageId).catch(() => {})
      const now = await app.ctx.db
        .selectFrom('page_docs')
        .select(['revision', 'schema_version'])
        .where('page_id', '=', pageId)
        .executeTakeFirstOrThrow()
      expect(now).toEqual({ revision: 2, schema_version: SCHEMA_VERSION + 1 })
      await until(() => docsOf(app).live.open(pageId) === undefined)
      leave()
    })

    it('an edit is computed from what the other process stored', async () => {
      const { owner, pageId, ref, edit, markdown, leave } = await page(app, second)
      const old = await ref('p0')
      await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'v' })
      types(second, owner, pageId, 'p0', ' IMPORTANT')
      await second.ctx.docs.flush(pageId)
      // This process still shows the old text.
      expect(await ref('p0')).toEqual(old)
      expect((await edit({ ...DELETE, ...old })).status).toBe(409)
      expect(await markdown()).toContain('one IMPORTANT')
      leave()
    })

    it('an edit is computed again when the other process stores the page meanwhile', async () => {
      const { owner, pageId, ref, edit, markdown, leave } = await page(app, second)
      const operation = { ...DELETE, ...(await ref('p0')) }
      const { pool } = docsOf(app)
      const run = pool.run
      pool.run = (async (task: { kind: string }) => {
        const result = await run.call(pool, task as never)
        if (task.kind === 'edit' && types(second, owner, pageId, 'p0', ' IMPORTANT')) {
          pool.run = run
          await second.ctx.docs.flush(pageId)
        }
        return result
      }) as typeof run
      expect((await edit(operation)).status).toBe(409)
      expect(await markdown()).toContain('one IMPORTANT')
      leave()
    })

    it('blocks move once and completely when the other process stores the target page meanwhile', async () => {
      const { owner, space, token, pageId, markdown, leave } = await page(app, second)
      const target = await createPage(app, space, { blocks: [{ id: 'other', type: 'paragraph', content: 'target' }] })
      const { pool } = docsOf(app)
      const run = pool.run
      pool.run = (async (task: { kind: string }) => {
        if (task.kind === 'derive') {
          pool.run = run
          const operations = [{ op: 'append', markdown: 'from the other process' }]
          expect((await agent(second, token, 'POST', `/pages/${target}/edits`, { operations })).status).toBe(200)
        }
        return run.call(pool, task as never)
      }) as typeof run
      const body = { blockIds: ['p0'], targetPageId: target }
      expect((await agent(app, token, 'POST', `/pages/${pageId}/move-blocks`, body)).status).toBeLessThan(300)
      expect(await markdown()).not.toContain('one')
      const moved = (await owner.ok('GET', `/pages/${target}/content?format=markdown`)).markdown
      expect(moved).toMatch(/^target\s+from the other process\s+one\s*$/)
      leave()
    })

    it('a version has what the other process stored, and leaves the notes on authors it does not cover', async () => {
      const { owner, pageId, edit, ref, versions, leave } = await page(app, second)
      types(second, owner, pageId, 'p0', ' IMPORTANT')
      await second.ctx.docs.flush(pageId)
      await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'v' })
      expect(await versions()).toEqual([expect.stringContaining('one IMPORTANT')])

      types(second, owner, pageId, 'p0', ' AGAIN')
      const { live } = docsOf(app)
      const newest = live.newest
      // Stored by the other process after this one has looked for news.
      live.newest = async (id) => {
        const snapshot = await newest.call(live, id)
        await second.ctx.docs.flush(pageId)
        return snapshot
      }
      await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'w' }).finally(() => {
        live.newest = newest
      })
      expect((await versions())[0]).not.toContain('AGAIN')
      expect((await edit({ ...DELETE, ...(await ref('p0', second)) }, second)).status).toBe(200)
      expect((await versions())[0]).toContain('one IMPORTANT AGAIN')
      leave()
    })

    it('keeps what was typed here into a block that the other process deleted, before this one knew', async () => {
      const { owner, pageId, ref, edit, markdown, versions, leave } = await page(app, second)
      expect((await edit({ ...DELETE, ...(await ref('p0')) })).status).toBe(200)
      types(second, owner, pageId, 'p0', ' IMPORTANT')
      await second.ctx.docs.flush(pageId)
      expect(await markdown()).not.toContain('IMPORTANT')
      expect((await versions())[0]).toMatch(/nested\s+IMPORTANT\s*$/)
      leave()
    })
  })

  it('no word is lost, whatever agents do and whenever people type (random)', async () => {
    const act = fc.record({
      kind: fc.constantFrom(
        'delete',
        'move',
        'section',
        'replace',
        'heading',
        'text',
        'append',
        'away',
        'restore',
        'flush',
      ),
      block: fc.nat(8),
      second: fc.boolean(),
    })
    const typed = fc.record({ after: fc.nat(6), block: fc.nat(8), second: fc.boolean() })
    const run = fc.record({
      processes: fc.constantFrom(1, 2),
      acts: fc.array(fc.array(act, { minLength: 1, maxLength: 2 }), { minLength: 4, maxLength: 10 }),
      typing: fc.array(typed, { minLength: 10, maxLength: 40 }),
    })
    let refused = 0
    let applied = 0
    let typedWords = 0
    await fc.assert(
      fc.asyncProperty(run, async ({ processes, acts, typing }) => {
        const apps = processes === 2 ? [app, second] : [app]
        const { owner, space, token, pageId, leave } = await page(...apps)
        const away = await createPage(app, space, { blocks: [{ id: 'away', type: 'paragraph', content: 'away' }] })
        const start = await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'start' })
        const at = (isSecond: boolean) => (isSecond ? apps.at(-1)! : app)
        const ids = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'h', 'i', 'n']
        const words: string[] = []
        let wait = 0
        const type = () => {
          if (wait-- > 0) return
          const next = typing[words.length % typing.length]!
          wait = next.after
          const word = `word${words.length}x`
          if (types(at(next.second), owner, pageId, ids[next.block]!, ` ${word}`)) words.push(word)
        }
        const stops = apps.map((one) => onSteps(one, type))
        const perform = async ({ kind, block, second: isSecond }: (typeof acts)[number][number], index: number) => {
          const where = at(isSecond)
          if (kind === 'flush') return where.ctx.docs.flush(pageId)
          if (kind === 'restore') {
            const { status } = await agent(where, token, 'POST', `/versions/${start.id}/restore`)
            return expect([200, 204, 409]).toContain(status)
          }
          const content = await docsOf(where).read(owner.actor, pageId, 'blocks')
          const blockId = ids[block]!
          const { checksum } = content.blocks!.find(({ id }) => id === blockId) ?? {}
          const after = ids[(block + 3) % 6]!
          const edits: Record<string, unknown> = {
            delete: { op: 'delete', blockId, checksum },
            move: { op: 'move', blockId, after },
            section: { op: 'move', blockId: 'h', after, section: true },
            replace: { op: 'replace', blockId, checksum, markdown: `agent ${index}` },
            heading: { op: 'replace', blockId, checksum, markdown: `## agent ${index}` },
            text: { op: 'replace_text', blockId, find: TEXTS[block] ?? 'nested', replace: `agent ${index}` },
            append: { op: 'append', markdown: `agent ${index}` },
          }
          const { status, body } =
            kind === 'away'
              ? await agent(where, token, 'POST', `/pages/${pageId}/move-blocks`, {
                  blockIds: [blockId],
                  targetPageId: away,
                })
              : await agent(where, token, 'POST', `/pages/${pageId}/edits`, { operations: [edits[kind]] })
          if (status < 300) applied++
          else refused++
          expect([200, 204, 400, 409], JSON.stringify(body)).toContain(status)
        }
        try {
          for (const [index, together] of acts.entries())
            await Promise.all(together.map((one, n) => perform(one, index * 2 + n)))
        } finally {
          for (const stop of stops) stop()
          for (const one of [...apps, ...apps]) for (const id of [pageId, away]) await one.ctx.docs.flush(id)
          leave()
        }
        const texts = [
          ...(await versions(owner, pageId)),
          ...(await versions(owner, away)),
          (await docsOf(app).read(owner.actor, away, 'markdown')).markdown!,
          (await docsOf(app).read(owner.actor, pageId, 'markdown')).markdown!,
        ]
        typedWords += words.length
        for (const word of words)
          expect(
            texts.some((text) => text.includes(word)),
            word,
          ).toBe(true)
      }),
      { numRuns: Number(process.env['FC_RUNS'] ?? 15), seed, endOnFailure: true },
    )
    expect(applied).toBeGreaterThan(refused / 4)
    expect(typedWords).toBeGreaterThan(applied / 4)
  }, 300_000)
})
