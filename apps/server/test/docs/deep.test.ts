import { MAX_DOC_DEPTH } from '@twigpage/schema/editor'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import type { Rescue } from '../../src/docs/rescue.ts'
import type { Docs } from '../../src/docs/service.ts'
import { createTestApp, type TestApp } from '../harness.ts'
import { agent, type Client, connect, createPage, paragraphs, setup, textOf, typeInto, until } from './helpers.ts'

/**
 * Updates that would make a page impossible to open are refused before they touch it, and if merging or repairing
 * fails anyway, the stored page stays as it was and opens again.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('pages nobody can break', () => {
  let app: TestApp
  const clients: Client[] = []
  const docs = () => app.ctx.docs as Docs
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
  })
  afterAll(async () => {
    for (const client of clients) client.destroy()
    await app.close()
  })
  const open = (pageId: string, user: NonNullable<Parameters<typeof connect>[2]>['user'], noReconnect = false) => {
    const client = connect(app, pageId, { user, noReconnect })
    clients.push(client)
    return client
  }
  const stored = async (pageId: string) =>
    app.ctx.db
      .selectFrom('page_docs')
      .select(['revision', 'ydoc'])
      .where('page_id', '=', pageId)
      .executeTakeFirstOrThrow()

  /** Writes `levels` paragraphs nested into each other into a new block, one level after the other. */
  const writeDeep = (client: Client, levels: number) =>
    client.doc.transact(() => {
      const group = client.fragment.get(0) as Y.XmlElement
      const container = new Y.XmlElement('blockContainer')
      container.setAttribute('id', 'deep')
      group.insert(1, [container])
      const first = new Y.XmlElement('paragraph')
      container.insert(0, [first])
      first.insert(0, [new Y.XmlText('y')])
      let at = new Y.XmlElement('paragraph')
      container.insert(1, [at])
      for (let level = 0; level < levels; level++) {
        const next = new Y.XmlElement('paragraph')
        at.insert(0, [next])
        at = next
      }
      at.insert(0, [new Y.XmlText('x')])
    })

  it('refuses an update that nests too deeply; its author is told, nobody else gets it, the page goes on', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('keep me', 'second') })
    const other = open(pageId, owner)
    const evil = open(pageId, owner, true)
    await Promise.all([other.synced, evil.synced])
    writeDeep(evil, 5000)
    await until(() => evil.reasons.length > 0, 5000, 'refusal')
    expect(evil.reasons).toContain('too-deep')
    await sleep(300)
    expect((other.fragment.get(0) as Y.XmlElement).length).toBe(2)
    typeInto(other, 0, 'still ')
    await until(async () => (await stored(pageId)).revision > 1, 10_000, 'save')
    const token = await owner.token('write')
    const edit = await agent(app, token, 'POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'append', markdown: 'from an agent' }],
    })
    expect(edit.status).toBe(200)
    await until(() => textOf(other.fragment).includes('from an agent'), 5000, 'agent edit shown')
    other.destroy()
    evil.destroy()
    await until(() => !docs().live.open(pageId), 5000, 'unload')
    const later = open(pageId, owner)
    await until(() => later.reasons.length > 0 || textOf(later.fragment).includes('from an agent'), 5000, 'reopen')
    expect(later.reasons).toEqual([])
    expect(textOf(later.fragment)).toContain('still keep me')
  })

  it('takes a page nested almost as deep as allowed, and saves and opens it again', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('top') })
    const writer = open(pageId, owner)
    await writer.synced
    // The text of the deepest paragraph ends at level MAX_DOC_DEPTH.
    writeDeep(writer, MAX_DOC_DEPTH - 5)
    await until(() => !writer.provider.hasUnsyncedChanges, 5000, 'ack')
    await sleep(300)
    expect(writer.reasons).toEqual([])
    await until(async () => (await stored(pageId)).revision > 1, 10_000, 'save')
    writer.destroy()
    await until(() => !docs().live.open(pageId), 5000, 'unload')
    const later = open(pageId, owner)
    await until(() => later.reasons.length > 0 || textOf(later.fragment).includes('top'), 5000, 'reopen')
    expect(later.reasons).toEqual([])
  })

  it('drops the open page and keeps the stored one if merging an update fails', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('stored text') })
    const writer = open(pageId, owner)
    const reader = open(pageId, owner)
    await Promise.all([writer.synced, reader.synced])
    const tracker = docs().live.tracker(docs().live.open(pageId)!)!
    const rescue = tracker.rescue as Rescue & { apply: Rescue['apply'] }
    rescue.apply = () => {
      throw new Error('merging broke')
    }
    typeInto(writer, 0, 'lost ')
    await until(() => writer.reasons.length > 0 && reader.reasons.length > 0, 5000, 'connections closed')
    expect(writer.reasons).toContain('unavailable')
    expect(reader.reasons).toContain('unavailable')
    expect((await stored(pageId)).revision).toBe(1)
    // Both come back to the stored page; the writer brings what it typed, which is merged as usual.
    await until(
      () => docs().live.open(pageId) !== undefined && docs().live.tracker(docs().live.open(pageId)!)!.rescue !== rescue,
      10_000,
      'reloaded',
    )
    await until(() => textOf(reader.fragment).includes('lost stored text'), 10_000, 'typed text back')
    await until(async () => (await stored(pageId)).revision > 1, 10_000, 'saved')
  })

  it('does not store a state whose repair fails, and opens the stored one again', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('keep me') })
    const evil = open(pageId, owner, true)
    await evil.synced
    const pool = docs().pool
    const run = pool.run.bind(pool)
    pool.run = ((task: Parameters<typeof run>[0]) =>
      task.kind === 'repair' ? Promise.reject(new Error('repair broke')) : run(task)) as typeof pool.run
    try {
      evil.doc.transact(() => {
        const element = new Y.XmlElement('marquee')
        element.insert(0, [new Y.XmlText('hidden text')])
        ;(evil.fragment.get(0) as Y.XmlElement).insert(1, [element])
      })
      await until(() => evil.reasons.length > 0, 10_000, 'closed')
      expect(evil.reasons).toContain('unavailable')
      expect((await stored(pageId)).revision).toBe(1)
    } finally {
      pool.run = run
    }
    evil.destroy()
    await until(() => !docs().live.open(pageId), 5000, 'unload')
    const later = open(pageId, owner)
    await until(() => later.reasons.length > 0 || textOf(later.fragment).includes('keep me'), 5000, 'reopen')
    expect(later.reasons).toEqual([])
    expect(textOf(later.fragment)).not.toContain('hidden text')
  })
})
