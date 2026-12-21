import { readdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ImportRun, Page } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { importFetch } from '../../src/imports/fetch.ts'
import { resumeRuns, runImportJob } from '../../src/imports/index.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

/**
 * Imports through the real server, against the fake source of the importers package on 127.0.0.1. The source is found
 * by its folder, so that nothing here names a product.
 */

interface FakeSource {
  url: string
  token: string
  knownEmail: string
  ids: {
    richPage: string
    hiddenPage: string
    plainPage: string
    database: string
    row: (n: number) => string
    relatedDatabase: string
    bigPage: string
  }
  requests(): number
  changePage(sourceId: string, text: string): void
  changeRowNumber(sourceId: string, value: number): void
  addPage(parentSourceId: string, title: string, text: string): string
  addRow(): string
  fail(match: RegExp, status: number, times?: number): void
  close(): Promise<void>
}

async function sourceName(): Promise<string> {
  const src = dirname(fileURLToPath(import.meta.resolve('@twigpage/importers')))
  const entries = await readdir(src, { withFileTypes: true })
  const names = entries.filter((e) => e.isDirectory() && e.name !== 'common').map((e) => e.name)
  if (names.length !== 1) throw new Error(`Expected one importer, found ${names.join(', ')}`)
  return names[0]!
}

async function startFake(): Promise<FakeSource> {
  const kit = (await import(`@twigpage/importers/testing/${await sourceName()}`)) as {
    startFakeSource: () => Promise<FakeSource>
  }
  return kit.startFakeSource()
}

interface Setup {
  app: TestApp
  admin: TestUser
  spaceId: string
  source: string
  fake: FakeSource
}

async function setup(allowLocal = true): Promise<Setup> {
  const source = await sourceName()
  const fake = await startFake()
  const app = await createTestApp({
    config: {
      ...(allowLocal ? { OUTBOUND_ALLOW: '127.0.0.1' } : {}),
      IMPORT_API_URLS: `${source}=${fake.url}`,
    },
  })
  // The source knows this person by email; the import links their values to the account.
  const admin = await app.user('Alice', { admin: true })
  const spaceId = await app.space({ [admin.id]: 'full' })
  return { app, admin, spaceId, source, fake }
}

const start = (s: Setup, extra: Record<string, unknown> = {}) =>
  s.admin.request('POST', '/admin/imports', { source: s.source, token: s.fake.token, spaceId: s.spaceId, ...extra })

async function runToEnd(s: Setup): Promise<ImportRun> {
  const reply = await start(s)
  expect(reply.status).toBe(201)
  await s.app.settle()
  return s.admin.ok('GET', `/admin/imports/${(reply.body as ImportRun).id}`) as Promise<ImportRun>
}

const bySource = async (app: TestApp, sourceId: string) =>
  app.ctx.db.selectFrom('pages').selectAll().where('source_id', '=', sourceId).executeTakeFirstOrThrow()

/** Every imported page with what changes when anything is written to it. */
async function state(app: TestApp, source: string) {
  const { rows } = await sql<{
    id: string
    updated_at: Date
    revision: number | null
    properties: unknown
    title: string
  }>`
    select p.id, p.updated_at, d.revision, p.properties, p.title from pages p left join page_docs d on d.page_id = p.id
    where p.source_system = ${source} order by p.id`.execute(app.ctx.db)
  return rows
}

const texts = (blocks: unknown): string[] => {
  const found: string[] = []
  JSON.stringify(blocks, (key, value: unknown) => {
    if (key === 'text' && typeof value === 'string') found.push(value)
    return value
  })
  return found
}

describe('an import through the server', () => {
  let s: Setup
  let first: ImportRun

  beforeAll(async () => {
    s = await setup()
    first = await runToEnd(s)
  }, 300_000)
  afterAll(async () => {
    await s.fake.close()
    await s.app.close()
  })

  it('imports pages, databases, rows, files and content, and reports what it could not carry over', async () => {
    expect({ status: first.status, error: first.error }).toEqual({ status: 'succeeded', error: null })
    expect(first.counts.pages).toBeGreaterThan(5)
    expect(first.counts.databases).toBeGreaterThan(3)
    expect(first.counts.rows).toBeGreaterThan(10)
    expect(first.counts.files).toBeGreaterThan(0)
    expect(first.problems.length).toBeGreaterThan(0)
    const kinds = first.problems.map((p) => p.kind)
    expect(kinds).toContain('property_snapshot')
    expect(kinds).not.toContain('changed_on_both_sides')

    const rich = await bySource(s.app, s.fake.ids.richPage)
    expect(rich.space_id).toBe(s.spaceId)

    // Old links: pages carry their own id, databases that of the database and not of its data source.
    const old = await s.admin.ok<Page>('GET', `/pages/by-source/${s.fake.ids.richPage.replaceAll('-', '')}`)
    expect(old.id).toBe(rich.id)
    const aliases = await s.app.ctx.db.selectFrom('import_items').selectAll().where('kind', '=', 'alias').execute()
    expect(aliases.length).toBeGreaterThan(2)
    for (const alias of aliases) {
      const reply = await s.admin.request<Page>('GET', `/pages/by-source/${alias.source_id.replaceAll('-', '')}`)
      expect(reply.body).toMatchObject({ id: alias.page_id, kind: 'database' })
    }
    const blocks = await s.app.ctx.docs.blocks(rich.id)
    const types = new Set<string>()
    JSON.stringify(blocks, (key, value: unknown) => {
      if (key === 'type' && typeof value === 'string') types.add(value)
      return value
    })
    for (const type of ['heading', 'table', 'callout', 'math', 'columnList', 'codeBlock', 'unknown', 'image'])
      expect(types).toContain(type)

    const database = await bySource(s.app, s.fake.ids.database)
    expect(database.kind).toBe('database')
    const properties = await s.app.ctx.databases.properties(database.id)
    expect(properties.length).toBeGreaterThan(5)
    const row = await bySource(s.app, s.fake.ids.row(1))
    expect(row.database_id).toBe(database.id)
  })

  it('deletes the token and the checkpoint, and notifies nobody', async () => {
    const run = await s.app.ctx.db
      .selectFrom('import_runs')
      .selectAll()
      .where('id', '=', first.id)
      .executeTakeFirstOrThrow()
    expect(run.token).toBeNull()
    expect(run.checkpoint).toBeNull()
    const notifications = await s.app.ctx.db.selectFrom('notifications').select('id').execute()
    expect(notifications).toEqual([])
  })

  it('records the start with the source and the name of the target space, but not the token', async () => {
    const entry = await s.app.ctx.db
      .selectFrom('audit_log')
      .select('data')
      .where('action', '=', 'import.started')
      .where('target_id', '=', first.id)
      .executeTakeFirstOrThrow()
    expect(entry.data).toEqual({ source: s.source, spaceId: s.spaceId, space: 'Space' })
    expect(JSON.stringify(entry.data)).not.toContain(s.fake.token)
  })

  it('lists runs for administrators only', async () => {
    const list = (await s.admin.ok('GET', '/admin/imports')) as ImportRun[]
    expect(list.map((r) => r.id)).toContain(first.id)
    const person = await s.app.user('Bob')
    expect((await person.request('GET', '/admin/imports')).status).toBe(403)
    expect((await person.request('GET', `/admin/imports/${first.id}`)).status).toBe(403)
    expect((await start({ ...s, admin: person })).status).toBe(403)
  })

  it('changes nothing in a second run when nothing changed', async () => {
    const before = await state(s.app, s.source)
    const second = await runToEnd(s)
    expect(second.status).toBe('succeeded')
    expect(second.counts).toEqual({ pages: 0, databases: 0, rows: 0, blocks: 0, files: 0, relations: 0 })
    expect(await state(s.app, s.source)).toEqual(before)
  })

  it('takes over changes of the source, keeps changes made here and reports changes on both sides', async () => {
    const { ids } = s.fake
    s.fake.changePage(ids.plainPage, 'Added in the source')
    s.fake.changeRowNumber(ids.row(5), 42)
    // Changed here only.
    const rich = await bySource(s.app, ids.richPage)
    await s.admin.ok('PATCH', `/pages/${rich.id}`, { title: 'Renamed here' })
    // Changed on both sides.
    const hidden = await bySource(s.app, ids.hiddenPage)
    await s.admin.ok('PATCH', `/pages/${hidden.id}`, { title: 'Hidden, renamed here' })
    s.fake.changePage(ids.hiddenPage, 'Changed in the source as well')

    const third = await runToEnd(s)
    expect(third.status).toBe('succeeded')
    const plain = await bySource(s.app, ids.plainPage)
    expect(texts(await s.app.ctx.docs.blocks(plain.id))).toContain('Added in the source')
    const database = await bySource(s.app, ids.database)
    const estimate = (await s.app.ctx.databases.properties(database.id)).find((p) => p.name === 'Estimate')!
    expect((await bySource(s.app, ids.row(5))).properties[estimate.id]).toBe(42)
    expect((await bySource(s.app, ids.richPage)).title).toBe('Renamed here')
    const hiddenAfter = await bySource(s.app, ids.hiddenPage)
    expect(hiddenAfter.title).toBe('Hidden, renamed here')
    expect(texts(await s.app.ctx.docs.blocks(hidden.id))).not.toContain('Changed in the source as well')
    const conflicts = third.problems.find((p) => p.kind === 'changed_on_both_sides')!
    expect(conflicts.examples.map((e) => e.pageId)).toEqual([hidden.id])
    // The page that changed only in the source keeps its earlier content as a version.
    const versions = await s.app.ctx.db
      .selectFrom('page_versions')
      .select('kind')
      .where('page_id', '=', plain.id)
      .execute()
    expect(versions.map((v) => v.kind)).toContain('before_import')
  })
})

describe('a later run after changes here', () => {
  let s: Setup
  beforeAll(async () => {
    s = await setup()
    expect((await runToEnd(s)).status).toBe('succeeded')
  }, 300_000)
  afterAll(async () => {
    await s.fake.close()
    await s.app.close()
  })

  it('puts new pages below a page in the trash at the nearest reachable place, and adds no rows to a trashed database', async () => {
    const { ids } = s.fake
    const rich = await bySource(s.app, ids.richPage)
    const database = await bySource(s.app, ids.database)
    const rowsBefore = await s.app.ctx.db
      .selectFrom('pages')
      .select('id')
      .where('database_id', '=', database.id)
      .execute()
    // The database lies below this page, so it goes to the trash with it.
    await s.admin.ok('DELETE', `/pages/${rich.id}`)
    const fresh = s.fake.addPage(ids.richPage, 'Written later', 'New in the source')
    const row = s.fake.addRow()

    const run = await runToEnd(s)
    expect({ status: run.status, error: run.error }).toEqual({ status: 'succeeded', error: null })
    const kinds = run.problems.map((p) => p.kind)
    expect(kinds).not.toContain('item_failed')
    expect(run.problems.find((p) => p.kind === 'placed_elsewhere')?.count).toBe(1)
    expect(run.problems.find((p) => p.kind === 'deleted_here')?.examples.map((e) => e.pageId)).toContain(rich.id)

    const placed = await bySource(s.app, fresh)
    expect(placed.deleted_at).toBeNull()
    expect(placed.space_id).toBe(s.spaceId)
    if (placed.parent_id) {
      const parent = await s.app.ctx.db
        .selectFrom('pages')
        .select(['deleted_at', 'kind'])
        .where('id', '=', placed.parent_id)
        .executeTakeFirstOrThrow()
      expect(parent).toEqual({ deleted_at: null, kind: 'page' })
    }
    expect(texts(await s.app.ctx.docs.blocks(placed.id))).toContain('New in the source')
    const rows = await s.app.ctx.db.selectFrom('pages').select('id').where('source_id', '=', row).execute()
    expect(rows).toEqual([])
    const rowsAfter = await s.app.ctx.db
      .selectFrom('pages')
      .select('id')
      .where('database_id', '=', database.id)
      .execute()
    expect(rowsAfter).toHaveLength(rowsBefore.length)
    // The trashed page stays where its owner put it.
    expect((await bySource(s.app, ids.richPage)).deleted_at).not.toBeNull()
  }, 300_000)

  it('stores titles and texts with characters the database refuses, cleaned', async () => {
    const dirty = s.fake.addPage(s.fake.ids.plainPage, 'Nul\u0000 and lone\uD800 half', 'Text\u0000 with\uDC00 rest')
    const run = await runToEnd(s)
    expect({ status: run.status, error: run.error }).toEqual({ status: 'succeeded', error: null })
    const page = await bySource(s.app, dirty)
    expect(page.title).toBe('Nul and lone\uFFFD half')
    expect(texts(await s.app.ctx.docs.blocks(page.id))).toContain('Text with\uFFFD rest')
  }, 300_000)
})

describe('a stopped import', () => {
  let s: Setup
  beforeAll(async () => {
    s = await setup()
  })
  afterAll(async () => {
    await s.fake.close()
    await s.app.close()
  })

  it('continues after a restart without duplicating anything', async () => {
    const reply = await start(s)
    const run = reply.body as ImportRun
    // The worker dies after some requests: the abort comes from outside, as when the server stops.
    const controller = new AbortController()
    const watch = setInterval(() => {
      if (s.fake.requests() > 60) controller.abort(new Error('Server stops'))
    }, 5)
    await runImportJob(s.app.ctx, run.id, controller.signal)
    clearInterval(watch)
    const stopped = await s.app.ctx.db
      .selectFrom('import_runs')
      .selectAll()
      .where('id', '=', run.id)
      .executeTakeFirstOrThrow()
    expect({ status: stopped.status, error: stopped.error }).toEqual({ status: 'running', error: null })
    expect(stopped.checkpoint).not.toBeNull()
    expect(stopped.token).not.toBeNull()
    const partial = await state(s.app, s.source)
    expect(partial.length).toBeGreaterThan(0)

    const second = await s.app.restart()
    expect(await resumeRuns(second.ctx)).toBe(1)
    await second.settle()
    const done = (await s.admin.ok('GET', `/admin/imports/${run.id}`)) as ImportRun
    expect(done.status).toBe('succeeded')
    const { rows } = await sql<{ source_id: string }>`select source_id from pages where source_system = ${s.source}
      group by source_id having count(*) > 1`.execute(second.ctx.db)
    expect(rows).toEqual([])
    expect((await state(second, s.source)).length).toBeGreaterThan(partial.length)

    // A further run finds everything in place.
    const again = await runToEnd(s)
    expect(again.counts).toEqual({ pages: 0, databases: 0, rows: 0, blocks: 0, files: 0, relations: 0 })
  }, 300_000)
})

describe('starting and cancelling', () => {
  let s: Setup
  beforeAll(async () => {
    s = await setup()
  })
  afterAll(async () => {
    await s.fake.close()
    await s.app.close()
  })

  it('keeps the token only encrypted', async () => {
    const reply = await start(s)
    expect(reply.status).toBe(201)
    const run = reply.body as ImportRun
    expect(run.status).toBe('queued')
    const row = await s.app.ctx.db
      .selectFrom('import_runs')
      .select('token')
      .where('id', '=', run.id)
      .executeTakeFirstOrThrow()
    expect(row.token!.includes(Buffer.from(s.fake.token))).toBe(false)
    const cancelled = (await s.admin.ok('POST', `/admin/imports/${run.id}/cancel`)) as ImportRun
    expect(cancelled.status).toBe('cancelled')
    await s.app.settle()
    const after = await s.app.ctx.db
      .selectFrom('import_runs')
      .selectAll()
      .where('id', '=', run.id)
      .executeTakeFirstOrThrow()
    expect(after).toMatchObject({ status: 'cancelled', token: null })
    expect(await state(s.app, s.source)).toEqual([])
  })

  it('refuses unknown sources, roots and targets', async () => {
    expect((await start(s, { source: 'nothing-here' })).status).toBe(400)
    expect((await start(s, { roots: ['not a page'] })).status).toBe(400)
    const other = await s.app.space({ [s.admin.id]: 'view' }, 'Read only')
    expect((await start(s, { spaceId: other })).status).toBe(403)
    expect((await s.admin.request('GET', '/admin/imports/00000000-0000-4000-8000-000000000000')).status).toBe(404)
  })
})

describe('outbound protection', () => {
  it('refuses the source on a private address unless OUTBOUND_ALLOW names it', async () => {
    const s = await setup(false)
    try {
      const run = await runToEnd(s)
      expect(run.status).toBe('failed')
      expect(run.error).toMatch(/not allowed|private or reserved network/)
      expect(s.fake.requests()).toBe(0)
      const row = await s.app.ctx.db
        .selectFrom('import_runs')
        .select('token')
        .where('id', '=', run.id)
        .executeTakeFirstOrThrow()
      expect(row.token).toBeNull()
    } finally {
      await s.fake.close()
      await s.app.close()
    }
  })

  it('refuses private addresses over https as well, before connecting', async () => {
    const fetch = importFetch({ allow: [], apiUrl: 'https://10.0.0.1', maxBytes: 1000 })
    await expect(fetch('https://10.0.0.1/v1/search', { method: 'POST', body: '{}' })).rejects.toThrow(
      /private or reserved network/,
    )
    await expect(fetch('https://[::ffff:192.168.1.1]/file', { method: 'GET' })).rejects.toThrow(
      /private or reserved network/,
    )
  })
})
