import { parseLostWords, SAVED_MESSAGE } from '@twigpage/schema/editor'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { systemActor } from '../../apps/server/src/core/actor.ts'
import type { DomainEvents } from '../../apps/server/src/core/events.ts'
import type { Docs } from '../../apps/server/src/docs/service.ts'
import {
  agent,
  type Client,
  connect,
  createPage,
  paragraphs,
  readBlocks,
  setup,
  until,
} from '../../apps/server/test/docs/helpers.ts'
import { createTestApp, type TestApp, type TestUser } from '../../apps/server/test/harness.ts'
import { containers, count, plainText, sleep, stateText, textOfBlock } from './support.ts'

/** What is confirmed must be stored; what is withdrawn must not be seen; and what happens to offline edits. */

const LOCAL = Symbol('local typing')

describe('chaos: durability and races', () => {
  let app: TestApp
  let docs: Docs
  const clients: Client[] = []
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
    docs = app.ctx.docs as Docs
  })
  afterAll(async () => {
    for (const client of clients) client.destroy()
    await app.close()
  })
  const open = (pageId: string, user: TestUser, offline?: Y.Doc) => {
    const client = connect(app, pageId, { user })
    // A tab that comes back with offline changes: its state goes into the new provider's document.
    if (offline) Y.applyUpdate(client.doc, Y.encodeStateAsUpdate(offline))
    clients.push(client)
    return client
  }
  const sqlRun = async (text: string) => {
    const client = new pg.Client({ connectionString: app.config.DATABASE_URL })
    await client.connect()
    try {
      await client.query(text)
    } finally {
      await client.end()
    }
  }
  const emit = <T extends keyof DomainEvents>(type: T, data: DomainEvents[T]) =>
    app.ctx.transaction(systemActor(), (tx) => tx.emit(type, data))
  const stored = async (pageId: string) => {
    const row = await app.ctx.db
      .selectFrom('page_docs')
      .select(['ydoc', 'revision'])
      .where('page_id', '=', pageId)
      .executeTakeFirstOrThrow()
    return { text: stateText(new Uint8Array(row.ydoc)), revision: row.revision }
  }
  const type = (client: Client, blockId: string, text: string, at?: number) => {
    const node = textOfBlock(containers(client.fragment).get(blockId)!)!
    client.doc.transact(() => node.insert(at ?? node.length, text), LOCAL)
  }

  it('answers an agent edit that could not be stored with an error and leaves the page as it was', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('durable') })
    const token = await owner.token('write')
    await sqlRun(`create or replace function chaos_refuse() returns trigger language plpgsql as $$
        begin raise exception 'chaos: saving refused'; end $$`)
    await sqlRun(`create trigger chaos_refuse before update on page_docs for each row
        when (new.page_id = '${pageId}') execute function chaos_refuse()`)
    const edit = await agent(app, token, 'POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'append', markdown: 'must not be lost' }],
    })
    // A success answer means stored. Here nothing could be stored, so the answer must not be a success.
    expect(edit.status).not.toBe(200)
    expect((await stored(pageId)).text).not.toContain('must not be lost')
    // Nothing was applied, so repeating the edit cannot double it.
    const live = await owner.ok('GET', `/pages/${pageId}/content?format=markdown`)
    expect(live.markdown).not.toContain('must not be lost')
    await sqlRun('drop trigger chaos_refuse on page_docs')
    const again = await agent(app, token, 'POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'append', markdown: 'must not be lost' }],
    })
    expect(again.status).toBe(200)
    expect(count((await stored(pageId)).text, 'must not be lost')).toBe(1)
  })

  it('closes a connection whose access is withdrawn while its document is still loading', async () => {
    const { owner, space, grant } = await setup(app)
    const editor = await app.user('Late editor')
    await grant(editor, 'edit')
    const pageId = await createPage(app, space, { blocks: paragraphs('secret text') })
    const run = docs.pool.run.bind(docs.pool)
    let loading = false
    docs.pool.run = (async (task: Parameters<typeof run>[0]) => {
      if (task.kind === 'validate') {
        loading = true
        await sleep(1000)
      }
      return run(task as never)
    }) as typeof docs.pool.run
    try {
      const client = open(pageId, editor)
      await until(() => loading, 5000, 'document loading')
      await app.ctx.db.deleteFrom('grants').where('target_id', '=', space).where('subject_id', '=', editor.id).execute()
      await emit('access.changed', { targetIds: [space], userIds: [editor.id] })
      await sleep(2000)
      expect(plainText(client.fragment)).not.toContain('secret text')
      expect(docs.connections.connectionsTo(pageId).filter((live) => live.actor.userId === editor.id)).toEqual([])
      // Afterwards nothing of the page reaches the connection either.
      const ownerClient = open(pageId, owner)
      await ownerClient.synced
      type(ownerClient, 'p0', ' more secrets')
      await sleep(500)
      expect(plainText(client.fragment)).not.toContain('more secrets')
    } finally {
      docs.pool.run = run
    }
  })

  it('undo in a client after the server changed the same block keeps the server change', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('base text', 'other') })
    const token = await owner.token('write')
    const client = open(pageId, owner)
    await client.synced
    const undo = new Y.UndoManager(client.fragment, { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 })
    type(client, 'p0', 'Hello ', 0)
    await until(() => !client.provider.hasUnsyncedChanges, 5000, 'ack')
    const replaced = await agent(app, token, 'POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'replace_text', blockId: 'p0', find: 'base', replace: 'BASE' }],
    })
    expect(replaced.status).toBe(200)
    await until(() => plainText(client.fragment).includes('BASE'), 5000, 'agent change at the client')
    undo.undo()
    await until(() => !client.provider.hasUnsyncedChanges, 5000, 'ack of undo')
    await sleep(300)
    expect(plainText(client.fragment).split('\n')[0]).toBe('BASE text')
    const blocks = await readBlocks(owner, pageId)
    expect(blocks[0]!.markdown.trim()).toBe('BASE text')

    // Undo of a deletion after the server replaced the whole block with a checksum.
    type(client, 'p1', ' typed', undefined)
    await until(() => !client.provider.hasUnsyncedChanges, 5000, 'ack')
    const current = (await readBlocks(owner, pageId))[1]!
    const replace = await agent(app, token, 'POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'replace', blockId: 'p1', checksum: current.checksum, markdown: '**other typed** by agent' }],
    })
    expect(replace.status).toBe(200)
    await until(() => plainText(client.fragment).includes('by agent'), 5000, 'agent replace at the client')
    undo.undo()
    await until(() => !client.provider.hasUnsyncedChanges, 5000, 'ack of undo')
    await sleep(300)
    const after = await owner.request('GET', `/pages/${pageId}/content?format=markdown`)
    expect(after.status).toBe(200)
    // Same content everywhere, and a document every reader can still open.
    const fresh = open(pageId, owner)
    await fresh.synced
    expect(plainText(fresh.fragment)).toBe(plainText(client.fragment))
    expect(after.body.markdown).toContain('by agent')
  })

  it('keeps text typed while a restore runs: either live afterwards or in the version saved before', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('one', 'two') })
    const version = await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'baseline' })
    const client = open(pageId, owner)
    await client.synced
    const { pool } = docs
    const run = pool.run
    // Somebody types when the restore is computed, right before it and the version of the page before it are stored.
    pool.run = (async (task: Parameters<typeof run>[0]) => {
      const result = await run.call(pool, task)
      if (task.kind === 'restore') {
        type(client, 'p0', ' TYPED-DURING-RESTORE')
        await until(() => !client.provider.hasUnsyncedChanges, 5000, 'ack')
        await sleep(100)
      }
      return result
    }) as typeof run
    try {
      expect((await owner.request('POST', `/versions/${version.id}/restore`)).status).toBe(200)
    } finally {
      pool.run = run
    }
    await docs.flush(pageId)
    const live = (await stored(pageId)).text
    const versions = await app.ctx.db
      .selectFrom('page_versions')
      .select('ydoc')
      .where('page_id', '=', pageId)
      .where('kind', '=', 'before_restore')
      .execute()
    const kept = versions.some((v) => stateText(new Uint8Array(v.ydoc)).includes('TYPED-DURING-RESTORE'))
    expect(live.includes('TYPED-DURING-RESTORE') || kept).toBe(true)
  })

  it('keeps offline edits when a version is restored meanwhile', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('one', 'two') })
    const token = await owner.token('write')
    const version = await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'baseline' })
    const appended = await agent(app, token, 'POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'append', blocks: [{ id: 'later', type: 'paragraph', content: 'added later' }] }],
    })
    expect(appended.status).toBe(200)
    const offline = open(pageId, owner)
    await offline.synced
    await until(() => containers(offline.fragment).has('later'), 5000, 'later block')
    offline.destroy()
    type(offline, 'p0', ' OFFLINE-IN-KEPT-BLOCK')
    type(offline, 'later', ' OFFLINE-IN-REMOVED-BLOCK')
    const restored = await owner.request('POST', `/versions/${version.id}/restore`)
    expect(restored.status).toBe(200)
    const back = open(pageId, owner, offline.doc)
    const told: string[] = []
    back.provider.on('stateless', ({ payload }: { payload: string }) => {
      const lost = parseLostWords(payload)
      if (lost) told.push(lost.text)
    })
    await back.synced
    await until(() => !back.provider.hasUnsyncedChanges, 10_000, 'offline edits sent')
    await docs.flush(pageId)
    const live = await owner.ok('GET', `/pages/${pageId}/content?format=markdown`)
    // Text typed offline into a block the restore kept survives.
    expect(live.markdown).toContain('OFFLINE-IN-KEPT-BLOCK')
    // Text typed offline into a block the restore removed reaches the server only after the block was deleted. It is
    // not on the page, but in a version, and the person who typed it is told.
    expect(live.markdown).not.toContain('OFFLINE-IN-REMOVED-BLOCK')
    expect(plainText(back.fragment)).not.toContain('OFFLINE-IN-REMOVED-BLOCK')
    const versions = await app.ctx.db.selectFrom('page_versions').select('ydoc').where('page_id', '=', pageId).execute()
    const inVersions = versions.some((v) => stateText(new Uint8Array(v.ydoc)).includes('OFFLINE-IN-REMOVED-BLOCK'))
    expect(inVersions).toBe(true)
    expect(told.at(-1)).toContain('OFFLINE-IN-REMOVED-BLOCK')
    // The text typed online before the restore is kept in the version saved before it.
    expect(versions.some((v) => stateText(new Uint8Array(v.ydoc)).includes('added later'))).toBe(true)
  })

  it('keeps a deletion a client has not sent yet when agents edit other blocks meanwhile', async () => {
    // Found by the model test (seeds 13 and 16): a mark deleted by its writer was back at the end.
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('one', 'two', 'three') })
    const token = await owner.token('write')
    const client = open(pageId, owner)
    await client.synced
    for (let n = 0; n < 20; n++) type(client, 'p1', ` M${n}Z`)
    await until(() => !client.provider.hasUnsyncedChanges, 5000, 'typed')
    client.destroy()
    const node = textOfBlock(containers(client.fragment).get('p1')!)!
    const at = (node.toString() as string).indexOf(' M5Z')
    client.doc.transact(() => node.delete(at, 4), LOCAL)
    const inserted = await agent(app, token, 'POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'insert', after: 'p1', blocks: [{ id: 'ag', type: 'paragraph', content: 'Agent text' }] }],
    })
    expect(inserted.status).toBe(200)
    const replaced = await agent(app, token, 'POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'replace_text', blockId: 'ag', find: 'text', replace: 'words' }],
    })
    expect(replaced.status).toBe(200)
    const back = open(pageId, owner, client.doc)
    await back.synced
    await until(() => !back.provider.hasUnsyncedChanges, 5000, 'deletion sent')
    await docs.flush(pageId)
    const text = (await stored(pageId)).text
    expect(count(text, ' M5Z')).toBe(0)
    for (const n of [0, 4, 6, 19]) expect(count(text, ` M${n}Z`)).toBe(1)
    expect(text).toContain('Agent words')
  })

  it('keeps offline edits of a page that was moved to the trash and restored meanwhile', async () => {
    const { owner, space } = await setup(app)
    const page = await owner.ok('POST', '/pages', { spaceId: space, title: 'Trash and back' })
    const pageId = page.id as string
    await agent(app, await owner.token('write'), 'POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'append', blocks: [{ id: 'k', type: 'paragraph', content: 'kept' }] }],
    })
    const client = open(pageId, owner)
    await client.synced
    await until(() => containers(client.fragment).has('k'), 5000, 'block')
    client.destroy()
    type(client, 'k', ' OFFLINE-DURING-TRASH')
    await owner.ok('DELETE', `/pages/${pageId}`)
    await app.settle()
    // While the page is in the trash the edits cannot be sent.
    const refused = open(pageId, owner, client.doc)
    await until(() => refused.reasons.length > 0, 5000, 'refusal')
    expect(refused.reasons[0]).toBe('no-access')
    refused.destroy()
    await owner.ok('POST', `/pages/${pageId}/restore`)
    const back = open(pageId, owner, client.doc)
    await back.synced
    await until(() => !back.provider.hasUnsyncedChanges, 5000, 'sent')
    await docs.flush(pageId)
    expect((await stored(pageId)).text).toContain('OFFLINE-DURING-TRASH')
  })

  it('releases a page purged while it was open and refuses later connections', async () => {
    const { owner, space } = await setup(app)
    const page = await owner.ok('POST', '/pages', { spaceId: space, title: 'Purge me' })
    const pageId = page.id as string
    const client = open(pageId, owner)
    await client.synced
    await owner.ok('DELETE', `/pages/${pageId}`)
    const admin = await app.user('Administrator', { admin: true })
    await admin.ok('DELETE', `/pages/${pageId}/permanently`)
    await app.settle()
    await until(() => !docs.live.open(pageId), 5000, 'document released')
    const late = connect(app, pageId, { user: owner })
    clients.push(late)
    await until(() => late.reasons.length > 0, 5000, 'refusal')
    expect(late.reasons[0]).toBe('no-access')
    const read = await owner.request('GET', `/pages/${pageId}/content`)
    expect(read.status).toBe(404)
  })

  it('does not merge a browser state newer than a database restored from an older backup', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('base') })
    const backupOf = () =>
      app.ctx.db
        .selectFrom('page_docs')
        .select(['ydoc', 'revision', 'schema_version', 'updated_at'])
        .where('page_id', '=', pageId)
        .executeTakeFirstOrThrow()
    const restore = (backup: Awaited<ReturnType<typeof backupOf>>) =>
      app.ctx.db.updateTable('page_docs').set(backup).where('page_id', '=', pageId).execute()
    const browser = open(pageId, owner)
    await browser.synced
    type(browser, 'p0', ' BACKED-UP')
    await until(() => !browser.provider.hasUnsyncedChanges, 5000, 'sent')
    await docs.flush(pageId)
    const backup = await backupOf()
    type(browser, 'p0', ' AFTER-BACKUP')
    await until(() => !browser.provider.hasUnsyncedChanges, 5000, 'sent')
    await docs.flush(pageId)
    // The browser has seen the save after the backup (its stamp), then loses the connection.
    await until(
      () => browser.doc.getMap('twigpage').get('saved') === `twigpage-stamp:${backup.revision + 1}`,
      5000,
      'stamp of the save after the backup',
    )
    browser.destroy()
    type(browser, 'p0', ' OFFLINE')
    await until(() => !docs.live.open(pageId), 5000, 'unload')
    // The operator restores the database from the backup.
    await restore(backup)
    const back = open(pageId, owner, browser.doc)
    await until(() => back.reasons.includes('restored'), 10_000, 'refusal')
    back.destroy()
    await docs.flush(pageId)
    const text = (await stored(pageId)).text
    expect(text).toContain('BACKED-UP')
    expect(text).not.toContain('AFTER-BACKUP')
    expect(text).not.toContain('OFFLINE')
    // Others go on editing the restored page; the old browser state is still refused, also after new saves.
    const other = open(pageId, owner)
    await other.synced
    for (const word of [' NEW-ONE', ' NEW-TWO']) {
      type(other, 'p0', word)
      await until(() => !other.provider.hasUnsyncedChanges, 5000, 'sent')
      await docs.flush(pageId)
    }
    const again = open(pageId, owner, browser.doc)
    await until(() => again.reasons.includes('restored'), 10_000, 'refusal after new saves')
    again.destroy()
    await docs.flush(pageId)
    const later = (await stored(pageId)).text
    expect(later).toContain('NEW-TWO')
    expect(later).not.toContain('AFTER-BACKUP')
    expect(plainText(other.fragment)).not.toContain('AFTER-BACKUP')
  })

  it('merges a browser state whose saves another instance stored', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('base') })
    const second = await app.restart()
    try {
      const browser = open(pageId, owner)
      await browser.synced
      type(browser, 'p0', ' ON-FIRST')
      await until(() => !browser.provider.hasUnsyncedChanges, 5000, 'sent')
      await docs.flush(pageId)
      // The second instance opens the page before the browser's next save there.
      const watcher = connect({ ...app, url: second.url } as TestApp, pageId, { user: owner })
      clients.push(watcher)
      await watcher.synced
      type(browser, 'p0', ' SECOND-SAVE')
      await until(() => !browser.provider.hasUnsyncedChanges, 5000, 'sent')
      await docs.flush(pageId)
      browser.destroy()
      // Reconnecting to the other instance, whose open copy lacks the latest stamp, is no restore.
      const moved = connect({ ...app, url: second.url } as TestApp, pageId, { user: owner })
      clients.push(moved)
      Y.applyUpdate(moved.doc, Y.encodeStateAsUpdate(browser.doc))
      await moved.synced
      await until(() => plainText(watcher.fragment).includes('SECOND-SAVE'), 10_000, 'merged on the second instance')
      expect(moved.reasons).not.toContain('restored')
    } finally {
      await second.stop()
    }
  })

  it('says "saved" to a browser only when all it sent is in the database', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('base') })
    const client = open(pageId, owner)
    // What a browser would show: saved only if the message comes with nothing unacknowledged and no change since.
    let saved = false
    let checks: Promise<void>[] = []
    const problems: string[] = []
    client.doc.on('update', (_update: Uint8Array, origin: unknown) => {
      if (origin === LOCAL) saved = false
    })
    client.provider.on('stateless', ({ payload }: { payload: string }) => {
      if (payload !== SAVED_MESSAGE || client.provider.hasUnsyncedChanges) return
      saved = true
      // Everything this browser typed must be in the database at this very moment.
      const expected = plainText(client.fragment)
      checks.push(
        stored(pageId).then(({ text }) => {
          const words = new Set(text.split(/\s+/))
          for (const word of expected.split(/\s+/).filter((w) => w.startsWith('W')))
            if (!words.has(word)) problems.push(`"saved" before ${word} was stored`)
        }),
      )
    })
    await client.synced
    await until(() => saved, 5000, 'saved after connecting to a stored page')
    for (let n = 0; n < 40; n++) {
      type(client, 'p0', ` W${n}`)
      await sleep(n % 7 === 0 ? 300 : 20)
    }
    await until(() => saved, 10_000, 'saved after typing')
    await Promise.all(checks)
    expect(problems).toEqual([])
    expect((await stored(pageId)).text).toContain('W39')

    // While the database refuses to store, the browser never hears "saved"; afterwards it does.
    await sqlRun(`create or replace function chaos_refuse() returns trigger language plpgsql as $$
        begin raise exception 'chaos: saving refused'; end $$`)
    await sqlRun(`create trigger chaos_refuse before update on page_docs for each row
        when (new.page_id = '${pageId}') execute function chaos_refuse()`)
    checks = []
    type(client, 'p0', ' WREFUSED')
    await sleep(1500)
    expect(saved).toBe(false)
    await sqlRun('drop trigger chaos_refuse on page_docs')
    await until(() => saved, 15_000, 'saved once the database takes it again')
    await Promise.all(checks)
    expect(problems).toEqual([])
    expect((await stored(pageId)).text).toContain('WREFUSED')
  })
})
