import type { AuditEntry, DeletedSpace, Page, QueryResult } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newId } from '../../src/core/ids.ts'
import { cleanUpFiles } from '../../src/files/index.ts'
import { purgeSpace, resumePurges } from '../../src/pages/deleted-spaces.ts'
import { rebuildWords } from '../../src/search/index.ts'
import { download } from '../files/support.ts'
import type { TestUser } from '../harness.ts'
import { type TreeTest, treeTest } from './helpers.ts'
import { worldOf } from './world.ts'

describe('a space that is deleted for good', () => {
  let t: TreeTest
  let admin: TestUser
  let reader: TestUser

  beforeAll(async () => {
    t = await treeTest({ real: true })
    admin = await t.app.user('Administrator', { admin: true })
    reader = await t.app.user('Reader')
  })
  afterAll(() => t.close())

  const space = (name: string) => t.app.space({ [t.owner.id]: 'full', [reader.id]: 'view' }, name)
  const remove = (id: string, name: string) => t.owner.ok('DELETE', `/spaces/${id}?confirm=${encodeURIComponent(name)}`)
  const purge = (id: string, name: string) =>
    admin.request('DELETE', `/admin/deleted-spaces/${id}?confirm=${encodeURIComponent(name)}`)
  const entry = async (id: string) =>
    (await admin.ok<DeletedSpace[]>('GET', '/admin/deleted-spaces')).find((one) => one.id === id)
  const pagesOf = async (id: string) =>
    (await t.app.ctx.db.selectFrom('pages').select('id').where('space_id', '=', id).execute()).length

  /** Pages below each other in groups of ten, written directly: creating thousands through the API takes too long. */
  async function fill(spaceId: string, pages: number): Promise<void> {
    const ids = Array.from({ length: pages }, () => newId())
    const parents = ids.map((_, i) => (i < 10 ? null : ids[Math.floor(i / 10)]!))
    await sql`insert into pages (id, space_id, parent_id, position, title, access_root)
      select p.id, ${spaceId}::uuid, p.parent, 'a' || p.id, 'Page', ${spaceId}::uuid
      from unnest(${ids}::uuid[], ${parents}::uuid[]) as p(id, parent)`.execute(t.app.ctx.db)
    await sql`insert into page_docs (page_id, ydoc, revision, schema_version)
      select id, ''::bytea, 1, 1 from unnest(${ids}::uuid[]) as p(id)`.execute(t.app.ctx.db)
  }

  /** Tables with a row that holds one of these texts, also inside of documents. */
  async function tablesWith(texts: string[]): Promise<string[]> {
    const { db } = t.app.ctx
    const { rows: tables } = await sql<{ name: string }>`
      select format('%I.%I', table_schema, table_name) as name from information_schema.tables
      where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`.execute(db)
    const patterns = texts.flatMap((one) => [`%${one}%`, `%${Buffer.from(one).toString('hex')}%`])
    const found: string[] = []
    for (const { name } of tables) {
      const { rows } = await sql`select 1 from ${sql.raw(name)} as one
        where one::text ilike any(${patterns}::text[]) limit 1`.execute(db)
      if (rows.length) found.push(name)
    }
    return found.sort()
  }

  it('leaves nothing behind but an entry in the audit log', async () => {
    const w = await worldOf(t, reader)
    const ids = Object.values(w.ids)
    const all = await tablesWith([w.word])
    // The search would mean nothing if it did not find the space while it is there.
    for (const table of ['pages', 'page_docs', 'page_versions', 'comments', 'properties', 'views', 'notifications'])
      expect(all).toContain(`public.${table}`)

    await remove(w.spaceId, w.name)
    await t.app.settle()
    expect(await entry(w.spaceId)).toMatchObject({ purging: false, pageCount: 6 })
    expect((await purge(w.spaceId, w.name)).status).toBe(200)
    expect(await entry(w.spaceId)).toMatchObject({ purging: true })
    // A second request does no harm, but there is no way back.
    expect((await purge(w.spaceId, w.name)).status).toBe(200)
    expect((await admin.request('POST', `/admin/deleted-spaces/${w.spaceId}/restore`)).status).toBe(409)
    await t.app.settle()
    expect(await entry(w.spaceId)).toBeUndefined()

    // A page elsewhere shows one of the files: it goes over to that page. The other one waits for the clean-up.
    expect((await download(t.app, t.owner, `/files/${w.ids.file}`)).statusCode).toBe(200)
    expect((await download(t.app, t.owner, `/files/${w.ids.ownFile}`)).statusCode).toBe(404)
    await t.app.ctx.db
      .updateTable('files')
      .set({ name: 'picture.png', source_id: null })
      .where('id', '=', w.ids.file)
      .execute()
    await cleanUpFiles(t.app.ctx, new Date(Date.now() + 1000 * 86_400_000))
    await rebuildWords(t.app.ctx.db)
    // The audit log names pages by their title, so that it says what was deleted. It keeps no content.
    expect(await tablesWith([w.word])).toEqual(['public.audit_log'])
    expect(await tablesWith([`Content ${w.word}`, `Value ${w.word}`, `Comment ${w.word}`])).toEqual([])

    // Only ids are left: in what happened, and in the page and the database outside that pointed into the space.
    const gone = [w.spaceId, ...ids.filter((id) => id !== w.ids.file)]
    const left = (await tablesWith(gone)).filter((table) => !table.startsWith('jobs.'))
    expect(left).toEqual([
      'public.audit_log',
      'public.events',
      'public.page_docs',
      'public.page_links',
      'public.properties',
      'public.property_log',
    ])
    const audit = await admin.ok<{ items: AuditEntry[] }>('GET', `/admin/audit?targetId=${w.spaceId}`)
    expect(audit.items[0]).toMatchObject({
      action: 'space.purged',
      targetName: w.name,
      data: { name: w.name, pages: 7 },
    })

    // What pointed into the space still works.
    const content = await t.owner.ok<{ blocks: unknown[] }>('GET', `/pages/${w.linking.id}/content?format=blocks`)
    expect(content.blocks).toHaveLength(3)
    const { rows } = await t.owner.ok<QueryResult>('POST', `/databases/${w.other.id}/query`, {})
    expect(rows).toHaveLength(1)
    expect(rows[0]!.properties[w.relation] ?? []).toEqual([])
    await t.owner.ok('PATCH', `/pages/${w.otherRow}`, { title: 'Still there' })
  })

  it('goes on after an interruption, also in a server that starts later', async () => {
    const spaceId = await space('Interrupted')
    await fill(spaceId, 700)
    await remove(spaceId, 'Interrupted')
    await t.app.ctx.db.updateTable('spaces').set({ purging_since: new Date() }).where('id', '=', spaceId).execute()

    const already = new AbortController()
    already.abort()
    await purgeSpace(t.app.ctx, spaceId, already.signal)
    expect(await pagesOf(spaceId)).toBe(700)

    // The server stops after two portions.
    const stopping = new AbortController()
    let portions = 0
    const stop = t.app.ctx.bus.onAny((event) => {
      if (event.type === 'page.purged' && ++portions === 2) stopping.abort()
    })
    await purgeSpace(t.app.ctx, spaceId, stopping.signal)
    stop()
    const left = await pagesOf(spaceId)
    expect(left).toBeGreaterThan(0)
    expect(left).toBeLessThan(700)
    expect(await entry(spaceId)).toMatchObject({ purging: true, pageCount: left })

    const later = await t.app.restart()
    await resumePurges(later.ctx)
    await later.settle()
    await later.stop()
    expect(await pagesOf(spaceId)).toBe(0)
    expect(await entry(spaceId)).toBeUndefined()
  })

  it('is not touched by a job for a space that came back or was never to be deleted for good', async () => {
    const spaceId = await space('Safe')
    await t.page('Page', null, { spaceId })
    const signal = new AbortController().signal
    await purgeSpace(t.app.ctx, spaceId, signal)
    await remove(spaceId, 'Safe')
    await purgeSpace(t.app.ctx, spaceId, signal)
    expect(await pagesOf(spaceId)).toBe(1)
    await admin.ok('POST', `/admin/deleted-spaces/${spaceId}/restore`)
    await resumePurges(t.app.ctx)
    await t.app.settle()
    expect(await t.level(reader, null, spaceId)).toEqual(['Page'])
  })

  it('is either restored or deleted for good, never both', async () => {
    for (let i = 0; i < 5; i++) {
      const name = `Both ${i}`
      const spaceId = await space(name)
      await t.page('Page', null, { spaceId })
      await remove(spaceId, name)
      const [restored, purged] = await Promise.all([
        admin.request('POST', `/admin/deleted-spaces/${spaceId}/restore`),
        purge(spaceId, name),
      ])
      await t.app.settle()
      if (restored.status === 200) {
        expect(purged.status).toBe(404)
        expect(await pagesOf(spaceId)).toBe(1)
      } else {
        expect([restored.status, purged.status]).toEqual([409, 200])
        expect(await pagesOf(spaceId)).toBe(0)
      }
    }
  })

  it('lets others work on their pages meanwhile', async () => {
    const spaceId = await space('Large')
    await fill(spaceId, 3000)
    const parent = await t.page('Parent')
    await remove(spaceId, 'Large')
    await t.app.ctx.db.updateTable('spaces').set({ purging_since: new Date() }).where('id', '=', spaceId).execute()
    let running = true
    const work = purgeSpace(t.app.ctx, spaceId, new AbortController().signal).finally(() => {
      running = false
    })
    const waits: number[] = []
    while (running) {
      const start = performance.now()
      // Creating and moving pages needs the lock of the tree.
      const page = await t.owner.ok<Page>('POST', '/pages', { spaceId: t.spaceId, parentId: parent.id, title: 'New' })
      await t.owner.ok('POST', `/pages/${page.id}/move`, { spaceId: t.spaceId, parentId: null })
      waits.push(performance.now() - start)
    }
    await work
    expect(await pagesOf(spaceId)).toBe(0)
    // One transaction for everything would let through a single change, after all of the work.
    expect(waits.length).toBeGreaterThan(3)
    expect(Math.max(...waits)).toBeLessThan(2000)
  })
})
