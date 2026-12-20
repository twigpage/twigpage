import { parseLostWords, SAVED_MESSAGE } from '@twigpage/schema/editor'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type * as Y from 'yjs'
import { LOST_WORDS_VERSION_NAME } from '../../src/docs/live.ts'
import type { Docs } from '../../src/docs/service.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import {
  agent,
  blockIn,
  type Client,
  connect,
  createPage,
  dragBlock,
  type Line,
  lineOf,
  setup,
  typeInBlock,
  until,
} from './helpers.ts'

/**
 * Words are on their way between browser and server while somebody else moves or removes the block they were typed
 * into. They end on the page, or in a version and in a message to the one who typed them.
 */

const seed = Number(process.env['FC_SEED'] ?? Date.now() % 2 ** 31)
console.log(`docs late words seed: ${seed} (repeat with FC_SEED=${seed})`)

const DELAY = 60
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const texts = ['one', 'two', 'three', 'four', 'five']
const BLOCKS = [
  ...texts.map((content, index) => ({ id: `p${index}`, type: 'paragraph', content })),
  { id: 'i', type: 'bulletListItem', content: 'item', children: [{ id: 'n', type: 'paragraph', content: 'nested' }] },
] as never

interface Person {
  client: Client
  line: Line
  user: TestUser
  /** What the server sent back, by the id of the message. */
  lost: Map<string, string>
  /** What the browser would show as saved, with the text of the page at that time. */
  saved: number
}

describe('words that are on their way while their block is moved or removed', () => {
  let app: TestApp
  let second: TestApp
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
    second = await app.restart()
  })
  afterAll(() => app.close())

  async function person(pageId: string, user: TestUser, delay = DELAY, at = app): Promise<Person> {
    const client = connect({ ...app, url: at.url }, pageId, { user })
    const result: Person = { client, line: lineOf(client), user, lost: new Map(), saved: 0 }
    client.provider.on('stateless', ({ payload }: { payload: string }) => {
      const words = parseLostWords(payload)
      if (words) result.lost.set(words.id, words.text)
      if (payload === SAVED_MESSAGE && !client.provider.hasUnsyncedChanges) result.saved += 1
    })
    await client.synced
    result.line.ms = delay
    return result
  }

  async function page(people = 1) {
    const { owner, space, grant } = await setup(app)
    const token = await owner.token()
    const pageId = await createPage(app, space, { blocks: BLOCKS })
    const users = [owner]
    while (users.length < people) {
      const user = await app.user(`Person ${users.length}`)
      await grant(user)
      users.push(user)
    }
    const all = await Promise.all(users.map((user) => person(pageId, user)))
    const edit = async (operation: { op: string; blockId?: string; [key: string]: unknown }) => {
      const { blocks } = await owner.ok('GET', `/pages/${pageId}/content?format=blocks`)
      const { checksum } = blocks.find(({ id }: { id: string }) => id === operation.blockId) ?? {}
      const operations = [operation.op === 'move' ? operation : { ...operation, checksum }]
      const { status } = await agent(app, token, 'POST', `/pages/${pageId}/edits`, { operations })
      expect(status).toBe(200)
    }
    return {
      owner,
      space,
      token,
      pageId,
      people: all,
      edit,
      markdown: async () => (await owner.ok('GET', `/pages/${pageId}/content?format=markdown`)).markdown as string,
      /** The page in each version, or in those that keep lost words. */
      versions: async (which: 'all' | 'lost' = 'lost'): Promise<string[]> => {
        const { items } = await owner.ok('GET', `/pages/${pageId}/versions`)
        return Promise.all(
          items
            .filter(({ name }: { name: string }) => which === 'all' || name === LOST_WORDS_VERSION_NAME)
            .map(async ({ id }: { id: string }) =>
              (await owner.ok('GET', `/versions/${id}/content?format=markdown`)).markdown.trim(),
            ),
        )
      },
      /** Until everything has arrived and is stored. */
      async settle() {
        await sleep(DELAY * 3)
        await app.ctx.docs.flush(pageId)
        await sleep(DELAY * 3)
      },
      leave: () => {
        for (const { client } of all) client.destroy()
      },
    }
  }

  /** One message for each key, as a browser sends them. Nothing of it arrives before the last key is typed. */
  async function typeKeys({ client, line }: Person, blockId: string, text: string): Promise<void> {
    line.hold()
    for (const key of text) {
      expect(typeInBlock(client, blockId, key)).toBe(true)
      await sleep(5)
    }
    line.release()
  }

  it('are kept in one version and sent back when the block is deleted, and "saved" waits for that', async () => {
    const { people, edit, versions, markdown, settle, leave } = await page()
    const [author] = people as [Person]
    author.line.hold()
    await edit({ op: 'delete', blockId: 'p0' })
    const before = author.saved
    await typeKeys(author, 'p0', ' IMPORTANT')
    await until(() => author.lost.size > 0)
    expect(author.saved).toBe(before)
    await until(() => author.saved > before)
    expect(await versions()).toEqual([expect.stringMatching(/^two\s.*nested\s+IMPORTANT$/s)])
    await settle()
    expect([...author.lost.values()]).toEqual(['IMPORTANT'])
    expect(await markdown()).not.toContain('IMPORTANT')
    expect(await versions()).toHaveLength(1)
    leave()
  })

  it('follow a block that an agent moves or turns into a heading, and nobody notices', async () => {
    for (const operation of [
      { op: 'move', blockId: 'p0', after: 'p3' },
      { op: 'replace', blockId: 'p0', markdown: '# one' },
    ]) {
      const { people, edit, versions, markdown, settle, leave } = await page()
      const [author] = people as [Person]
      author.line.hold()
      await edit(operation)
      await typeKeys(author, 'p0', ' IMPORTANT')
      await settle()
      expect(await markdown()).toMatch(operation.op === 'move' ? /four\s+one IMPORTANT\s+five/ : /^# one IMPORTANT$/m)
      expect(blockIn(author.client.fragment, 'p0')?.toString()).toContain('one IMPORTANT')
      expect(author.lost.size).toBe(0)
      expect(await versions()).toEqual([])
      leave()
    }
  })

  it('follow a block that a person moves, whoever comes first', async () => {
    const { people, versions, markdown, settle, leave } = await page(2)
    const [author, other] = people as [Person, Person]
    dragBlock(other.client, 'p0', 3)
    await typeKeys(author, 'p0', ' LATE')
    await typeKeys(author, 'p2', ' EARLY')
    dragBlock(other.client, 'p2', 0)
    await settle()
    expect(await markdown()).toMatch(/^three EARLY\s+two\s+four\s+one LATE\s+five/)
    expect([author.lost.size, other.lost.size]).toEqual([0, 0])
    expect(await versions()).toEqual([])
    leave()
  })

  it('come back to their author when a person deletes the block without having seen them', async () => {
    const { people, versions, settle, leave } = await page(2)
    const [author, other] = people as [Person, Person]
    other.line.hold()
    typeInBlock(author.client, 'p1', ' IMPORTANT')
    await settle()
    const group = other.client.fragment.get(0) as Y.XmlElement
    group.delete(1)
    other.line.release()
    await settle()
    expect([...author.lost.values()]).toEqual(['IMPORTANT'])
    expect(other.lost.size).toBe(0)
    expect(await versions()).toEqual([expect.stringMatching(/IMPORTANT$/)])
    leave()
  })

  it('also when they were typed offline', async () => {
    const { people, edit, versions, markdown, settle, leave } = await page()
    const [author] = people as [Person]
    author.client.socket.disconnect()
    await sleep(DELAY * 3)
    await typeKeys(author, 'p0', ' typed offline')
    await typeKeys(author, 'p1', ' as well')
    await typeKeys(author, 'n', ' and here')
    await edit({ op: 'delete', blockId: 'p0' })
    await edit({ op: 'delete', blockId: 'i' })
    await edit({ op: 'move', blockId: 'p1', after: 'p3' })
    // Nobody else has the page open: what was moved is only in the database.
    await until(() => app.ctx.docs !== null)
    await author.client.socket.connect()
    await until(() => author.lost.size > 0)
    await settle()
    const told = [...author.lost.values()].join('\n')
    expect(told).toContain('typed offline')
    expect(told).toContain('and here')
    const [version, ...more] = await versions()
    expect(version).toMatch(/typed offline/)
    expect(version).toMatch(/and here/)
    expect(more).toEqual([])
    expect([await markdown(), told].join()).toContain('as well')
    leave()
  })

  /** Acts once, as soon as a worker has done a task of this kind. What waits for the task waits for `act` as well. */
  function after(kind: string, act: () => Promise<unknown>): () => void {
    const { pool } = app.ctx.docs as Docs
    const { run } = pool
    let isDone = false
    pool.run = (async (task: Parameters<typeof run>[0]) => {
      const result = await run.call(pool, task)
      if (task.kind === kind && !isDone) {
        isDone = true
        await act()
      }
      return result
    }) as typeof run
    return () => {
      pool.run = run
    }
  }

  it('come back in one piece if a save comes between two portions of a word', async () => {
    for (const when of ['after the save', 'during the save', 'with another connection']) {
      // The other one keeps the page open.
      const { people, pageId, edit, versions, settle, leave } = await page(2)
      const [author] = people as [Person]
      author.line.hold()
      await edit({ op: 'delete', blockId: 'p0' })
      typeInBlock(author.client, 'p0', ' IMPORTA')
      const goOn = async () => {
        typeInBlock(author.client, 'p0', 'NT words')
        await sleep(DELAY * 3)
      }
      const stop = when === 'during the save' ? after('withLines', goOn) : () => {}
      await sleep(DELAY * 3)
      await app.ctx.docs.flush(pageId).finally(stop)
      if (when === 'with another connection') {
        author.client.socket.disconnect()
        await sleep(DELAY * 3)
        author.line.release()
        author.line.hold()
      }
      if (when !== 'during the save') await goOn()
      if (when === 'with another connection') await author.client.socket.connect()
      author.line.release()
      await until(() => author.lost.size > 0)
      await settle()
      expect({ when, told: [...author.lost.values()] }).toEqual({ when, told: ['IMPORTANT words'] })
      expect((await versions())[0]).toMatch(/nested\s+IMPORTANT words$/)
      leave()
    }
  })

  it('come back in one piece if the first portion is taken away while a restore is stored', async () => {
    const { people, owner, pageId, versions, settle, leave } = await page()
    const [author] = people as [Person]
    const { id } = await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'start' })
    await owner.ok('POST', `/pages/${pageId}/edits`, { operations: [{ op: 'append', blocks: [{ id: 'new' }] }] })
    await until(() => blockIn(author.client.fragment, 'new') !== null)
    author.line.hold()
    // Too often to compute the restore again each time.
    const { pool } = app.ctx.docs as Docs
    const { run } = pool
    const portions = ['IM', 'PORT', 'ANT']
    pool.run = (async (task: Parameters<typeof run>[0]) => {
      const result = await run.call(pool, task)
      if (task.kind === 'restore') {
        typeInBlock(author.client, 'new', portions.shift()!)
        await sleep(DELAY * 3)
      }
      return result
    }) as typeof run
    await owner.ok('POST', `/versions/${id}/restore`).finally(() => {
      pool.run = run
    })
    expect(portions).toEqual([])
    typeInBlock(author.client, 'new', ' words')
    await sleep(DELAY * 3)
    author.line.release()
    await settle()
    expect((await versions())[0]).toMatch(/ words$/)
    expect([...author.lost.values()]).toEqual([expect.stringMatching(/ANT words$/)])
    leave()
  })

  it('come back from a move to another page', async () => {
    const { people, owner, space, token, pageId, versions, settle, leave } = await page()
    const [author] = people as [Person]
    const target = await createPage(app, space, { markdown: 'target' })
    const body = { blockIds: ['p0'], targetPageId: target }
    author.line.hold()
    expect((await agent(app, token, 'POST', `/pages/${pageId}/move-blocks`, body)).status).toBeLessThan(300)
    await typeKeys(author, 'p0', ' IMPORTANT')
    await settle()
    expect([...author.lost.values()]).toEqual(['IMPORTANT'])
    expect(await versions()).toEqual([expect.stringMatching(/IMPORTANT$/)])
    expect((await owner.ok('GET', `/pages/${target}/content?format=markdown`)).markdown).not.toContain('IMPORTANT')
    leave()
  })

  it('no word disappears without notice with slow connections (random)', async () => {
    const act = fc.record({
      kind: fc.constantFrom('type', 'type', 'type', 'type', 'drag', 'remove', 'move', 'delete', 'heading', 'away'),
      who: fc.nat(2),
      block: fc.nat(6),
      wait: fc.constantFrom(0, 5, 20, 60),
    })
    const ids = ['p0', 'p1', 'p2', 'p3', 'p4', 'i', 'n']
    const counts = { page: 0, version: 0, told: 0 }
    await fc.assert(
      fc.asyncProperty(fc.array(act, { minLength: 20, maxLength: 50 }), fc.boolean(), async (acts, isApart) => {
        const { owner, space, token, pageId, people, versions, markdown, settle, leave } = await page(2)
        people.push(await person(pageId, owner, 20, isApart ? second : app))
        const away = await createPage(app, space, { markdown: 'away' })
        const typed: { word: string; author: Person }[] = []
        const meant = new Set<string>()
        const running: Promise<unknown>[] = []
        const post = (path: string, body: unknown) => running.push(agent(app, token, 'POST', path, body))
        for (const { kind, who, block, wait } of acts) {
          const author = people[who]!
          const blockId = ids[block]!
          const element = blockIn(author.client.fragment, blockId)
          if (kind === 'type') {
            const word = `w${typed.length}x`
            if (typeInBlock(author.client, blockId, ` ${word}`)) typed.push({ word, author })
          } else if (kind === 'drag') dragBlock(author.client, blockId, (block * 3) % 5)
          else if (kind === 'remove') {
            const root = author.client.fragment.get(0) as Y.XmlElement
            if (!element || element.parent !== root || root.length < 3) continue
            for (const [word] of element.toString().matchAll(/w\d+x/g)) meant.add(word)
            root.delete(root.toArray().indexOf(element))
          } else if (kind === 'away') post(`/pages/${pageId}/move-blocks`, { blockIds: [blockId], targetPageId: away })
          else {
            const { blocks } = await owner.ok('GET', `/pages/${pageId}/content?format=blocks`)
            const { checksum } = blocks.find(({ id }: { id: string }) => id === blockId) ?? {}
            const operation = {
              move: { op: 'move', blockId, after: ids[(block + 2) % 5] },
              delete: { op: 'delete', blockId, checksum },
              heading: { op: 'replace', blockId, checksum, markdown: '## agent' },
            }[kind]
            post(`/pages/${pageId}/edits`, { operations: [operation] })
          }
          await sleep(wait)
        }
        await Promise.all(running)
        await settle()
        for (const one of [second, app]) await one.ctx.docs.flush(pageId)
        await settle()
        // Each process may lack what the other one stored last. What is in the database has everything.
        leave()
        for (const one of [second, app]) await until(() => (one.ctx.docs as Docs).live.open(pageId) === undefined)
        const onPage = [
          await markdown(),
          (await owner.ok('GET', `/pages/${away}/content?format=markdown`)).markdown,
        ].join()
        const inVersions = (await versions('all')).join()
        for (const { word, author } of typed) {
          const isTold = [...author.lost.values()].some((text) => text.includes(word))
          if (onPage.includes(word)) counts.page++
          else if (inVersions.includes(word)) counts.version++
          if (isTold) counts.told++
          expect({ word, isKept: meant.has(word) || isTold || `${onPage}${inVersions}`.includes(word) }).toEqual({
            word,
            isKept: true,
          })
        }
      }),
      { numRuns: Number(process.env['FC_RUNS'] ?? 8), seed, endOnFailure: true },
    )
    process.stderr.write(`${JSON.stringify(counts)}\n`)
    // How the words are shared out depends on the speed of the host.
    expect(counts.page).toBeGreaterThan(0)
  }, 300_000)
})
