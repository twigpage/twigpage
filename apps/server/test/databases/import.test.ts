import type { Database, ImportResult, Page, Property, QueryResult } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DomainEvent } from '../../src/core/events.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { Receiver } from '../webhooks/receiver.ts'
import { option } from './support.ts'

/** CSV import with the real services: many rows at once must give the same as one row after the other. */

interface World {
  spaceId: string
  tasks: Database
  projects: Database
  rooms: Database
}

describe('import of rows from CSV', () => {
  let app: TestApp
  let owner: TestUser
  let editor: TestUser
  let ada: TestUser
  let ben: TestUser
  let receiver: Receiver
  const live: DomainEvent[] = []

  beforeAll(async () => {
    receiver = await new Receiver().start()
    app = await createTestApp({ config: { OUTBOUND_ALLOW: '127.0.0.1' } })
    owner = await app.user('Owner')
    editor = await app.user('Editor')
    ada = await app.user('Ada Example')
    ben = await app.user('Ben Example')
    app.ctx.bus.onAny((event) => void live.push(event))
  })
  afterAll(async () => {
    await app?.close()
    await receiver?.stop()
  })

  const load = async (
    user: TestUser,
    databaseId: string,
    csv: string | Buffer,
    { type = 'text/csv' }: { type?: string } = {},
  ) => {
    const reply = await app.http.inject({
      method: 'POST',
      url: `/api/v1/databases/${databaseId}/import`,
      headers: { cookie: user.cookie, 'x-csrf-token': user.csrfToken, 'content-type': type },
      payload: csv,
    })
    return { status: reply.statusCode, body: reply.json() }
  }
  const imported = async (user: TestUser, databaseId: string, csv: string): Promise<ImportResult> => {
    const reply = await load(user, databaseId, csv)
    expect(reply.status, JSON.stringify(reply.body)).toBe(200)
    return reply.body
  }
  const spaceFor = () =>
    app.space({ [owner.id]: 'full', [editor.id]: 'edit', [ada.id]: 'view', [ben.id]: 'view' }, 'Space')
  const database = (spaceId: string, title: string, properties: unknown[] = []) =>
    owner.ok<Database>('POST', '/databases', { spaceId, parentId: null, title, properties })
  const reload = (one: Database) => owner.ok<Database>('GET', `/databases/${one.id}`)
  const row = async (user: TestUser, one: Database, title: string, values: Record<string, unknown> = {}) => {
    const set = Object.fromEntries(Object.entries(values).map(([name, value]) => [property(one, name).id, value]))
    const body = { spaceId: await spaceOf(one.id), parentId: one.id, title }
    const page = await user.ok<Page>('POST', '/pages', {
      ...body,
      ...(Object.keys(set).length ? { properties: { set } } : {}),
    })
    return page.id
  }
  const spaceOf = async (pageId: string) =>
    (await app.ctx.db.selectFrom('pages').select('space_id').where('id', '=', pageId).executeTakeFirstOrThrow())
      .space_id
  const property = (one: Database, name: string): Property => {
    const found = one.properties.find((p) => p.name === name)
    if (!found) throw new Error(`No property ${name}`)
    return found
  }

  /** Databases with every type of property, every kind of relation, a template and a few rows. */
  async function world(): Promise<World> {
    const spaceId = await spaceFor()
    const projects = await database(spaceId, 'Projects')
    const rooms = await database(spaceId, 'Rooms')
    const tasks = await database(spaceId, 'Tasks', [
      { name: 'Note', type: 'text', config: {} },
      { name: 'Amount', type: 'number', config: {} },
      { name: 'Kind', type: 'select', config: { options: [option('Small', 'small'), option('Big', 'bigg')] } },
      { name: 'Tags', type: 'multi_select', config: { options: [option('Red', 'redd')] } },
      {
        name: 'State',
        type: 'status',
        config: {
          options: [
            option('Open', 'open', { group: 'todo' }),
            option('Waiting', 'wait', { group: 'todo' }),
            option('Done', 'done', { group: 'done' }),
          ],
          defaultOptionId: 'wait',
        },
      },
      { name: 'Phase', type: 'status', config: { options: [option('Plan', 'plan', { group: 'todo' })] } },
      { name: 'Day', type: 'date', config: {} },
      { name: 'Period', type: 'date', config: { withTime: true, withEnd: true } },
      { name: 'People', type: 'person', config: {} },
      { name: 'Lead', type: 'person', config: { single: true } },
      { name: 'Finished', type: 'checkbox', config: {} },
      { name: 'Site', type: 'url', config: {} },
      { name: 'Mail', type: 'email', config: {} },
      { name: 'Phone', type: 'phone', config: {} },
      { name: 'Files', type: 'files', config: {} },
      { name: 'Number', type: 'unique_id', config: { prefix: 'T-' } },
      { name: 'Created', type: 'created_time', config: {} },
      { name: 'Edited by', type: 'edited_by', config: {} },
      { name: 'Seen also', type: 'relation', config: { databaseId: projects.id } },
      { name: 'Projects', type: 'relation', config: { databaseId: projects.id }, inverseName: 'Tasks' },
      {
        name: 'Main project',
        type: 'relation',
        config: { databaseId: projects.id, single: true },
        inverseName: 'Main tasks',
      },
      { name: 'Rooms', type: 'relation', config: { databaseId: rooms.id }, inverseName: 'Used by' },
    ])
    await owner.ok('POST', `/databases/${tasks.id}/properties`, {
      name: 'Parent',
      type: 'relation',
      config: { databaseId: tasks.id, role: 'parent', single: true },
      inverseName: 'Sub-items',
    })
    // A room belongs to one task at a time.
    const usedBy = property(await reload(rooms), 'Used by')
    await owner.ok('PATCH', `/databases/${rooms.id}/properties/${usedBy.id}`, {
      definition: { type: 'relation', config: { ...usedBy.config, single: true } },
    })
    await owner.ok('POST', `/databases/${tasks.id}/templates`, { title: 'Template of a task' })
    const all = { spaceId, projects: await reload(projects), rooms: await reload(rooms), tasks: await reload(tasks) }
    const ids: Record<string, string> = {}
    for (const title of ['Alpha', 'Beta', 'Gamma']) ids[title] = await row(owner, all.projects, title)
    for (const title of ['North', 'South', 'West']) ids[title] = await row(owner, all.rooms, title)
    await row(owner, all.tasks, 'Old task', {
      Rooms: [ids['North'], ids['South']],
      Projects: [ids['Alpha']],
      'Main project': [ids['Gamma']],
    })
    await row(owner, all.tasks, 'Old child')
    return all
  }

  const HEADER =
    'Title,Note,Amount,Kind,Tags,State,Day,Period,People,Lead,Finished,Site,Mail,Phone,Seen also,Projects,' +
    'Main project,Rooms,Parent,Sub-items,Extra,Number,Files'
  const CSV = [
    HEADER,
    `First,"Hello, searchable",1.5,small,"Red, Blue",Done,2030-01-31,2030-02-01T10:00:00Z,"Ada Example, Ben Example",${'ben.example@example.com'},yes,https://example.com/a,ada@example.com,+49 30 1234567,"Beta, Alpha","Alpha, Beta",Beta,North,Old task,,new column,7,x`,
    'Second,"line one\nline two",many,Huge,"Blue, Green, Red",Later,someday,,Nobody,Ada Example,no,not a link,nobody,phone,Missing,"Beta, Missing",Beta,"North, West",Old task,Old child,,,',
    'Third',
    ',,,,,,,,,,,,,,,Alpha,Gamma,,,,only relations,,',
    'Änderung 😀,=1+1,-3,HUGE,,open,31.01.2030,,,"Ada Example, Ben Example",x,,,,,,,,,,,,',
  ].join('\r\n')

  /** The same as `CSV`, read by a person and created row by row, after the new options and the new column. */
  async function oneByOne(w: World): Promise<string[]> {
    const { tasks } = w
    const extend = async (name: string, added: object[]) => {
      const { type, config } = property(tasks, name)
      const options = [...(config as { options: object[] }).options, ...added]
      await owner.ok('PATCH', `/databases/${tasks.id}/properties/${property(tasks, name).id}`, {
        definition: { type, config: { ...config, options } },
      })
    }
    await extend('Kind', [option('Huge', 'huge')])
    await extend('Tags', [option('Blue', 'blue'), option('Green', 'green')])
    await extend('State', [option('Later', 'later', { group: 'todo' })])
    await owner.ok('POST', `/databases/${tasks.id}/properties`, { name: 'Extra', type: 'text', config: {} })
    const now = await reload(tasks)
    const id = async (title: string) =>
      (
        await app.ctx.db
          .selectFrom('pages')
          .select('id')
          .where('space_id', '=', w.spaceId)
          .where('title', '=', title)
          .executeTakeFirstOrThrow()
      ).id
    const ids = async (...titles: string[]) => Promise.all(titles.map(id))
    return [
      await row(editor, now, 'First', {
        Note: 'Hello, searchable',
        Amount: 1.5,
        Kind: 'small',
        Tags: ['redd', 'blue'],
        State: 'done',
        Day: { start: '2030-01-31', end: null },
        Period: { start: '2030-02-01T10:00:00Z', end: null },
        People: [ada.id, ben.id],
        Lead: [ben.id],
        Finished: true,
        Site: 'https://example.com/a',
        Mail: 'ada@example.com',
        Phone: '+49 30 1234567',
        'Seen also': await ids('Beta', 'Alpha'),
        Projects: await ids('Alpha', 'Beta'),
        'Main project': await ids('Beta'),
        Rooms: await ids('North'),
        Parent: await ids('Old task'),
        Extra: 'new column',
      }),
      await row(editor, now, 'Second', {
        Note: 'line one\nline two',
        Kind: 'huge',
        Tags: ['blue', 'green', 'redd'],
        State: 'later',
        Lead: [ada.id],
        Projects: await ids('Beta'),
        'Main project': await ids('Beta'),
        Rooms: await ids('North', 'West'),
        Parent: await ids('Old task'),
        'Sub-items': await ids('Old child'),
      }),
      await row(editor, now, 'Third'),
      await row(editor, now, '', {
        Projects: await ids('Alpha'),
        'Main project': await ids('Gamma'),
        Extra: 'only relations',
      }),
      await row(editor, now, 'Änderung 😀', {
        Note: '=1+1',
        Amount: -3,
        Kind: 'huge',
        State: 'open',
        Day: { start: '2030-01-31', end: null },
        Lead: [ada.id],
        Finished: true,
      }),
    ]
  }

  /** Everything about the space with names instead of ids, so that two spaces can be compared. */
  async function snapshot(w: World, since: number) {
    const { db } = app.ctx
    const databases = await Promise.all([w.tasks, w.projects, w.rooms].map(reload))
    const pages = await db
      .selectFrom('pages')
      .selectAll()
      .where('space_id', '=', w.spaceId)
      .orderBy('parent_id')
      .orderBy('position')
      .execute()
    const names = new Map<string, string>([[w.spaceId, 'space']])
    for (const page of pages) names.set(page.id, `page:${page.title}`)
    for (const one of databases)
      for (const p of one.properties) {
        names.set(p.id, `property:${p.name}`)
        for (const o of 'options' in p.config ? p.config.options : []) names.set(o.id, `option:${o.name}`)
      }
    /** Replaces the ids, also as keys, and sorts the keys. */
    const named = (value: unknown): unknown => {
      if (typeof value === 'string') return names.get(value) ?? value
      if (Array.isArray(value)) return value.map(named)
      if (value === null || typeof value !== 'object' || value instanceof Date) return value
      return Object.fromEntries(
        Object.entries(value)
          .map(([key, item]): [string, unknown] => [names.get(key) ?? key, named(item)])
          .sort(([a], [b]) => (a < b ? -1 : 1)),
      )
    }
    const pageIds = pages.map((page) => page.id)
    const log = await db
      .selectFrom('property_log')
      .selectAll()
      .where('page_id', 'in', pageIds)
      .orderBy('at')
      .orderBy('id')
      .execute()
    const { rows: relations } = await sql<Record<string, string>>`
      select r.property_id, r.from_page, r.to_page from relations r join pages p on p.id = r.from_page
      where p.space_id = ${w.spaceId}::uuid order by r.property_id, r.created_at, r.from_page, r.to_page`.execute(db)
    const { rows: docs } = await sql<{ id: string; text: string; vector: string; derive: number; revision: number }>`
      select page_id as id, search_text as text, search_vector::text as vector, derive_version as derive, revision,
        schema_version as schema from page_docs where page_id = any(${pageIds}::uuid[])`.execute(db)
    const content: [string, unknown][] = []
    const blockIds: string[] = []
    for (const page of pages) {
      const blocks = await app.ctx.docs.blocks(page.id)
      blockIds.push(...blocks.map((block) => block.id))
      content.push([page.title, blocks.map(({ id: _, ...block }) => block)])
    }
    expect(new Set(blockIds).size).toBe(blockIds.length)
    const stored = await db.selectFrom('events').selectAll().where('seq', '>', since).orderBy('seq').execute()
    const mine = stored.filter(
      ({ page_id, data }) =>
        pageIds.includes(page_id ?? '') || pageIds.includes(String((data as { databaseId?: string }).databaseId)),
    )
    const published = live.filter(({ seq }) => mine.some((event) => event.seq === seq))
    const notifications = await db
      .selectFrom('notifications')
      .select(['user_id', 'kind', 'page_id', 'excerpt', 'actor_id', 'agent'])
      .where('page_id', 'in', pageIds)
      .execute()
    const deliveries = await db
      .selectFrom('webhook_deliveries')
      .select(['event', 'body'])
      .orderBy('event_seq')
      .execute()
    const query = (one: Database, user: TestUser, body: object = {}) =>
      user.ok<QueryResult>('POST', `/databases/${one.id}/query`, { limit: 500, ...body })
    const searches = ['searchable', 'Second', 'Third', 'Änderung'].map((q) =>
      ada.ok('GET', `/search?q=${encodeURIComponent(q)}&spaceId=${w.spaceId}`),
    )
    const time = ['created_at', 'updated_at']
    return {
      names,
      pageIds,
      log: log.map((entry) => ({
        page: named(entry.page_id),
        field: named(entry.field),
        name: entry.field_name,
        actor: entry.actor_id,
        agent: entry.agent,
        old: named(entry.old_value),
        new: named(entry.new_value),
      })),
      events: mine.map(({ type, page_id, space_id, data, actor_id, agent }) =>
        named({ type, page_id, space_id, data, actor_id, agent }),
      ) as { type: string; page_id: string; data: { fields?: string[] } }[],
      published,
      stored: mine,
      deliveries: deliveries
        .filter(({ body }) => pageIds.includes((body as { page?: { id?: string } }).page?.id ?? ''))
        .map(({ event, body }) => ({ event, page: (body as { page: { title: string } }).page.title })),
      /** What must be the same without any allowance. */
      same: {
        pages: pages.map((page) =>
          named(Object.fromEntries(Object.entries(page).filter(([column]) => !time.includes(column)))),
        ),
        properties: databases.map((one) => named(one.properties.map(({ id: _, ...rest }) => rest))),
        // The order counts within one relation.
        relations: named(Object.groupBy(relations, (link) => String(names.get(link['property_id']!)))),
        docs: docs.map((doc) => named(doc)).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
        content,
        notifications: notifications.map(named).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
        rows: await Promise.all(
          databases.map(async (one) =>
            (await query(one, ada)).rows.map((r) => {
              const { [one.properties.find((p) => p.type === 'created_time')?.id ?? '']: _, ...properties } =
                r.properties
              return named({ title: r.title, properties })
            }),
          ),
        ),
        searches: (await Promise.all(searches)).map((result) =>
          result.hits.map((hit: { page: { title: string }; breadcrumbs: { title: string }[] }) => [
            hit.page.title,
            hit.breadcrumbs.map((b) => b.title),
          ]),
        ),
        found: (await query(databases[0]!, ada, { search: 'searchable' })).rows.map((r) => r.title),
      },
    }
  }
  type Snapshot = Awaited<ReturnType<typeof snapshot>>

  /**
   * The log of rows created one by one, with the changes that a page got through links from several of them as one. An
   * import writes one entry per page and property instead of ever longer lists.
   */
  function merged(log: Snapshot['log']): Snapshot['log'] {
    const result: Snapshot['log'] = []
    for (const entry of log) {
      const before = result.findLast((one) => one.page === entry.page && one.field === entry.field)
      if (before && before.actor === entry.actor && JSON.stringify(before.new) === JSON.stringify(entry.old))
        before.new = entry.new
      else result.push({ ...entry })
    }
    const empty = (value: unknown) => value === null || (Array.isArray(value) && value.length === 0)
    return result.filter((entry) => !(empty(entry.old) && empty(entry.new)))
  }
  const byPage = <T extends { page?: unknown; page_id?: unknown }>(list: T[]) => {
    const pages: Record<string, T[]> = {}
    for (const one of list)
      pages[String(one.page ?? one.page_id)] = [...(pages[String(one.page ?? one.page_id)] ?? []), one]
    return pages
  }
  const last = async () =>
    Number(
      (
        await app.ctx.db
          .selectFrom('events')
          .select((eb) => eb.fn.max('seq').as('seq'))
          .executeTakeFirst()
      )?.seq ?? 0,
    )

  it('gives the same as creating the rows one by one', async () => {
    const [a, b] = [await world(), await world()]
    for (const w of [a, b])
      await owner.ok('POST', '/webhooks', {
        name: 'Hook',
        url: receiver.url,
        events: ['page.created', 'properties.changed'],
        scopeId: w.spaceId,
      })
    await app.settle()
    live.length = 0
    let since = await last()
    const result = await imported(editor, a.tasks.id, CSV)
    await app.settle()
    const many = await snapshot(a, since)
    since = await last()
    const ids = await oneByOne(b)
    await app.settle()
    const single = await snapshot(b, since)

    expect(many.same).toEqual(single.same)
    // Not empty by accident.
    expect(many.same.rows[0]!.map((r) => (r as { title: string }).title)).toEqual([
      'Old task',
      'Old child',
      'First',
      'Second',
      'Third',
      '',
      'Änderung 😀',
    ])
    expect(many.same.searches.map((hits) => hits.length)).toEqual([0, 1, 1, 1])
    expect(many.same.found).toEqual(['First'])
    expect(many.same.notifications).toHaveLength(5)

    // The log of every page, in order.
    expect(byPage(many.log)).toEqual(byPage(merged(single.log)))
    expect(byPage(many.log)['page:First']!.map((entry) => entry.name)).toContain('Projects')

    // Every new row is announced like a single one; pages that rows link to are announced once.
    const created = (s: Snapshot) => byPage(s.events.filter((e) => e.type === 'page.created'))
    expect(created(many)).toEqual(created(single))
    expect(Object.keys(created(many))).toHaveLength(5)
    const changed = (s: Snapshot) =>
      Object.fromEntries(
        Object.entries(byPage(s.events.filter((e) => e.type === 'properties.changed' && e.page_id))).map(
          ([page, list]) => [page, [...new Set(list.flatMap((e) => e.data.fields!))].sort()],
        ),
      )
    // Moving a room on to the next row leaves nothing behind at the row before.
    const { 'page:First': first, ...others } = changed(many)
    const { 'page:First': firstSingle, ...othersSingle } = changed(single)
    expect(others).toEqual(othersSingle)
    expect([...first!, 'property:Rooms'].sort()).toEqual(firstSingle)
    expect(many.events.filter((e) => e.type === 'properties.changed').map((e) => e.page_id)).toHaveLength(
      Object.keys(changed(many)).length,
    )
    for (const s of [many, single]) {
      // Listeners get what is stored, after the commit and in the same order.
      expect(s.published.map(({ seq, type, data }) => ({ seq, type, data }))).toEqual(
        s.stored.map(({ seq, type, data }) => ({ seq, type, data })),
      )
      const deliveries = s.events.filter((e) => ['page.created', 'properties.changed'].includes(e.type))
      expect(s.deliveries.map(({ event, page }) => [event, `page:${page}`])).toEqual(
        deliveries.map((e) => [e.type, e.page_id]),
      )
    }

    // The answer names the rows in the order of the file, with what could not be read.
    expect(ids).toHaveLength(5)
    expect(result.created).toBe(5)
    expect(result.rows.map(({ line, pageId }) => [line, many.names.get(pageId!)])).toEqual([
      [2, 'page:First'],
      [3, 'page:Second'],
      [4, 'page:Third'],
      [5, 'page:'],
      [6, 'page:Änderung 😀'],
    ])
    expect(result.rows.map(({ problems }) => problems.map((p) => p.column))).toEqual([
      [],
      ['Amount', 'Day', 'People', 'Site', 'Mail', 'Phone', 'Seen also', 'Projects'],
      [],
      [],
      ['Lead'],
    ])
    expect(result.createdProperties.map((p) => p.name)).toEqual(['Extra'])
    expect(result.ignoredColumns).toEqual(['Number', 'Files'])
  })

  const rowsOf = (databaseId: string) =>
    app.ctx.db
      .selectFrom('pages')
      .select(['id', 'title', 'position', 'row_number'])
      .where('database_id', '=', databaseId)
      .orderBy('position')
      .execute()
  /** Everything an import changes, for "nothing has changed". */
  const state = async (databaseId: string) => ({
    rows: await rowsOf(databaseId),
    database: await owner.ok<Database>('GET', `/databases/${databaseId}`),
    next: await app.ctx.db.selectFrom('databases').selectAll().where('page_id', '=', databaseId).executeTakeFirst(),
    relations: await app.ctx.db.selectFrom('relations').selectAll().orderBy('from_page').orderBy('to_page').execute(),
    events: await last(),
    log: (await app.ctx.db.selectFrom('property_log').select('id').execute()).length,
    docs: (await app.ctx.db.selectFrom('page_docs').select('page_id').execute()).length,
  })

  it('needs the role edit', async () => {
    const { tasks } = await world()
    const outsider = await app.user('Outsider')
    const before = await state(tasks.id)
    const csv = 'Title,New\r\nRow,1'
    expect((await load(ada, tasks.id, csv)).status).toBe(403)
    expect((await load(outsider, tasks.id, csv)).status).toBe(404)
    // Not even what is wrong with the file.
    expect((await load(outsider, tasks.id, '')).status).toBe(404)
    const reply = await app.http.inject({
      method: 'POST',
      url: `/api/v1/databases/${tasks.id}/import`,
      headers: { authorization: `Bearer ${await owner.token('read')}`, 'content-type': 'text/csv' },
      payload: csv,
    })
    expect(reply.statusCode).toBe(403)
    expect(await state(tasks.id)).toEqual(before)
  })

  it('links only to pages the person may see', async () => {
    const { tasks, projects } = await world()
    const secret = await row(owner, projects, 'Secret')
    await owner.ok('PUT', `/pages/${secret}/grants`, {
      grants: [{ subject: { kind: 'user', id: owner.id }, role: 'full' }],
    })
    const result = await imported(editor, tasks.id, 'Title,Projects\r\nRow,"Alpha, Secret"')
    expect(result.rows[0]!.problems).toEqual([
      { column: 'Projects', message: 'Could not read "Alpha, Secret" as relation.' },
    ])
    const links = await app.ctx.db.selectFrom('relations').select('to_page').where('to_page', '=', secret).execute()
    expect(links).toEqual([])
  })

  it('leaves nothing behind when it fails', async () => {
    const { tasks } = await world()
    const before = await state(tasks.id)
    const many = Array.from({ length: 700 }, (_, i) => `Row ${i},Option ${i % 5},x,Alpha`)
    // The last row holds a character that cannot be stored.
    const broken = await load(editor, tasks.id, ['Title,Kind,New,Projects', ...many, 'Last,Small,a\0b,'].join('\r\n'))
    expect(broken.status).toBe(400)
    expect(await state(tasks.id)).toEqual(before)

    // A row above itself: the parent is found below the child.
    const loop = await load(editor, tasks.id, 'Title,Parent,Sub-items\r\nFine,,\r\nLoop,Old task,Old task')
    expect(loop.status).toBe(400)
    expect(loop.body.error.message).toContain('its own parent')
    expect(await state(tasks.id)).toEqual(before)

    // The very last statement fails.
    await sql`create function refuse_event() returns trigger language plpgsql as
      $$ begin raise exception 'refused'; end $$`.execute(app.ctx.db)
    await sql`create trigger refuse before insert on events for each row
      when (new.type = 'database.changed') execute function refuse_event()`.execute(app.ctx.db)
    live.length = 0
    try {
      const late = await load(editor, tasks.id, ['Title,Kind,Projects', ...many].join('\r\n'))
      expect(late.status).toBe(500)
    } finally {
      await sql`drop trigger refuse on events`.execute(app.ctx.db)
      await sql`drop function refuse_event()`.execute(app.ctx.db)
    }
    expect(live).toEqual([])
    expect(await state(tasks.id)).toEqual(before)
    // And the same file works afterwards.
    expect((await imported(editor, tasks.id, ['Title,Kind,New,Projects', ...many].join('\r\n'))).created).toBe(700)
  })

  it('keeps every row of imports, new rows and changes at the same time', async () => {
    const { tasks, spaceId } = await world()
    const deadlocks = async () =>
      (
        await sql<{ n: number }>`select deadlocks::int as n from pg_stat_database
          where datname = current_database()`.execute(app.ctx.db)
      ).rows[0]!.n
    const before = await deadlocks()
    const csv = (name: string) =>
      [
        `Title,Kind,Main project,Rooms,Column ${name}`,
        ...Array.from({ length: 300 }, (_, i) => `${name} ${i},${name} option,Alpha,North,${i}`),
      ].join('\r\n')
    const old = (await rowsOf(tasks.id)).find((one) => one.title === 'Old task')!
    const [a, b] = await Promise.all([
      imported(editor, tasks.id, csv('A')),
      imported(owner, tasks.id, csv('B')),
      ...Array.from({ length: 10 }, (_, i) => row(owner, tasks, `Single ${i}`, { Note: 'x' })),
      ...Array.from({ length: 10 }, (_, i) =>
        owner.ok('PATCH', `/pages/${old.id}/properties`, { set: { [property(tasks, 'Amount').id]: i } }),
      ),
      ...Array.from({ length: 5 }, () => owner.ok('POST', '/pages', { spaceId, parentId: null, title: 'Meanwhile' })),
    ])
    const rows = (await rowsOf(tasks.id)).filter((one) => one.row_number !== null)
    expect(rows).toHaveLength(2 + 600 + 10)
    expect(new Set(rows.map((one) => one.position)).size).toBe(rows.length)
    expect(rows.map((one) => Number(one.row_number)).sort((x, y) => x - y)).toEqual(rows.map((_, i) => i + 1))
    for (const [name, result] of [
      ['A', a],
      ['B', b],
    ] as const) {
      const mine = rows.filter((one) => one.title.startsWith(`${name} `))
      expect(mine.map((one) => one.title)).toEqual(Array.from({ length: 300 }, (_, i) => `${name} ${i}`))
      expect(mine.map((one) => one.id)).toEqual((result as ImportResult).rows.map((one) => one.pageId))
    }
    const after = await reload(tasks)
    const kinds = property(after, 'Kind')
    expect('options' in kinds.config && kinds.config.options.map((o) => o.name).sort()).toEqual(
      ['A option', 'B option', 'Big', 'Small'].sort(),
    )
    // The room went to the last row that asked for it.
    const { rows: rooms } = await sql<{ n: number }>`select count(*)::int as n from relations r
      join pages p on p.id = r.to_page where p.title = 'North' and p.space_id = ${spaceId}::uuid`.execute(app.ctx.db)
    expect(rooms[0]!.n).toBe(1)
    await sql`select pg_stat_force_next_flush()`.execute(app.ctx.db)
    expect(await deadlocks()).toBe(before)
  })

  const big = (count: number) =>
    [
      'Title,Note,Amount,Kind,Day,People,Finished',
      ...Array.from(
        { length: count },
        (_, i) => `Big ${i},Note ${i},${i},Option ${i % 7},2030-01-${10 + (i % 20)},Ada Example,${i % 2 ? 'yes' : ''}`,
      ),
    ].join('\r\n')

  it('imports 3,000 rows in seconds, while others wait only briefly', async () => {
    const { tasks, spaceId } = await world()
    let running = true
    const waits: number[] = []
    const others = (async () => {
      while (running) {
        const start = performance.now()
        await owner.ok('POST', '/pages', { spaceId, parentId: null, title: 'Meanwhile' })
        waits.push(performance.now() - start)
      }
    })()
    const start = performance.now()
    const result = await imported(editor, tasks.id, big(3000))
    const took = performance.now() - start
    running = false
    await others
    expect(result.created).toBe(3000)
    console.log(
      `import: 3,000 rows in ${took.toFixed(0)} ms, longest wait of others ${Math.max(...waits).toFixed(0)} ms`,
    )
    // It takes 3 seconds on a busy machine. One row after the other took two minutes there.
    expect(took).toBeLessThan(20_000)
    expect(Math.max(...waits)).toBeLessThan(15_000)
  }, 120_000)

  it('takes 10,000 rows and says when there are more', async () => {
    const { tasks } = await world()
    for (const tail of ['', '\r\n']) {
      const refused = await load(editor, tasks.id, big(10_001) + tail)
      expect(refused.status).toBe(400)
      expect(refused.body.error.message).toBe('At most 10000 rows per import.')
    }
    const before = (await rowsOf(tasks.id)).length
    // Spreadsheets add empty rows at the end.
    const result = await imported(editor, tasks.id, `${big(10_000)}${'\r\n,,,,,,'.repeat(5000)}`)
    expect(result.created).toBe(10_000)
    expect(await rowsOf(tasks.id)).toHaveLength(before + 10_000)
    const page = await ada.ok<QueryResult>('POST', `/databases/${tasks.id}/query`, { limit: 100 })
    expect(page.total).toBe(10_002)
    expect(page.rows.slice(2, 5).map((r) => r.title)).toEqual(['Big 0', 'Big 1', 'Big 2'])
  }, 120_000)

  it('keeps the order of links, also in copies of the rows', async () => {
    const { tasks, projects } = await world()
    for (const title of ['Zeta', 'Eta', 'Theta']) await row(owner, projects, title)
    const order = ['Theta', 'Alpha', 'Zeta', 'Eta']
    const result = await imported(editor, tasks.id, `Title,Projects\r\nRow,"${order.join(', ')}"`)
    const id = result.rows[0]!.pageId
    const copy = await editor.ok<{ id: string }>('POST', `/pages/${id}/duplicate`, { withChildren: false })
    for (const pageId of [id, copy.id]) {
      const { rows } = await sql<{ title: string }>`select p.title from relations r join pages p on p.id = r.to_page
        where r.from_page = ${pageId}::uuid order by r.created_at, r.to_page`.execute(app.ctx.db)
      expect(rows.map((one) => one.title)).toEqual(order)
    }
  })

  it('gives copies of a database the same rows in the same order', async () => {
    const { tasks } = await world()
    const before = property(tasks, 'Note').id
    await imported(
      editor,
      tasks.id,
      ['Title,Note,Kind', ...Array.from({ length: 30 }, (_, i) => `Row ${i},Note ${i},New ${i % 3}`)].join('\r\n'),
    )
    const copy = await owner.ok<{ id: string }>('POST', `/pages/${tasks.id}/duplicate`, { withChildren: true })
    const list = async (databaseId: string) =>
      (await owner.ok<QueryResult>('POST', `/databases/${databaseId}/query`, { limit: 100 })).rows.map((one) => ({
        title: one.title,
        note: one.properties[before],
      }))
    const rows = await list(tasks.id)
    expect(rows).toHaveLength(32)
    expect(await list(copy.id)).toEqual(rows)
    const numbers = (await rowsOf(copy.id)).filter((one) => one.row_number !== null)
    expect(numbers.map((one) => Number(one.row_number))).toEqual(rows.map((_, i) => i + 1))
  })

  it('reads its own export back without a loss', async () => {
    const spaceId = await spaceFor()
    const options = { options: [option('Red, light', 'redl'), option('24" screen', 'scrn'), option('-x', 'minu')] }
    const schema = [
      { name: 'Note', type: 'text', config: {} },
      { name: 'Phone', type: 'phone', config: {} },
      { name: 'Amount', type: 'number', config: {} },
      { name: 'Kind', type: 'select', config: options },
      { name: 'Tags', type: 'multi_select', config: options },
      { name: 'Day', type: 'date', config: { withEnd: true } },
      { name: 'Done', type: 'checkbox', config: {} },
      { name: '=Sum', type: 'text', config: {} },
    ]
    const [from, to] = [await database(spaceId, 'From', schema), await database(spaceId, 'To', schema)]
    const texts = [
      '- a list item',
      '-5 degrees',
      '-5',
      '+49 30 1234567',
      '=1+1',
      "'=1+1",
      "''=1",
      "'quoted'",
      "'",
      '@name',
      '\ttab',
      '\nline',
      'one\ntwo',
      ' spaces around ',
      'a,b;c"d"',
      '＝1',
      '%',
      'Müller',
    ]
    for (const [i, text] of texts.entries())
      await row(owner, from, text.trim(), {
        Note: text,
        Phone: '+49 30 1234567',
        Amount: i % 2 ? -1.5 : 1234.5,
        Kind: 'redl',
        Tags: ['redl', 'scrn', 'minu'],
        Day: { start: '2030-01-31', end: '2030-02-01' },
        Done: i % 2 === 0,
        '=Sum': text,
      })
    await row(owner, from, '')
    const exported = await app.http.inject({
      url: `/api/v1/databases/${from.id}/export.csv`,
      headers: { cookie: owner.cookie },
    })
    const result = await load(owner, to.id, exported.rawPayload)
    expect(result.body).toMatchObject({
      created: texts.length + 1,
      createdProperties: [],
      ignoredColumns: [],
      encoding: { name: 'utf-8', guessed: false },
    })
    expect((result.body as ImportResult).rows.flatMap((one) => one.problems)).toEqual([])
    const values = async (one: Database) =>
      (await owner.ok<QueryResult>('POST', `/databases/${one.id}/query`, { limit: 100 })).rows.map((found) => ({
        title: found.title,
        ...Object.fromEntries(one.properties.map((p) => [p.name, found.properties[p.id]])),
      }))
    const before = await values(from)
    expect(before.map((one) => one.title)).toEqual([...texts.map((text) => text.trim()), ''])
    expect(before[0]).toMatchObject({ Note: '- a list item', Phone: '+49 30 1234567' })
    expect(await values(to)).toEqual(before)
  })

  it('reads files in the encodings of spreadsheets and refuses others', async () => {
    const CSV = 'Title;Town\nMüller;Köln\n'
    const utf16 = Buffer.from(CSV, 'utf16le')
    const files: [Buffer, string, ImportResult['encoding'], string?][] = [
      [Buffer.from(CSV, 'latin1'), 'windows-1252', { name: 'windows-1252', guessed: true }],
      [Buffer.from(CSV, 'latin1'), 'charset', { name: 'windows-1252', guessed: false }, 'charset=windows-1252'],
      [Buffer.from(`﻿${CSV}`), 'utf-8', { name: 'utf-8', guessed: false }],
      [Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]), 'utf-16', { name: 'utf-16le', guessed: false }],
    ]
    for (const [file, name, encoding, charset] of files) {
      const { id } = await database(await spaceFor(), name)
      const type = charset ? `text/csv; ${charset}` : 'text/csv'
      const { status, body } = await load(owner, id, file, { type })
      expect(status, name).toBe(200)
      expect(body.encoding).toEqual(encoding)
      expect((await rowsOf(id)).map((one) => one.title)).toEqual(['Müller'])
      const page = await owner.ok<QueryResult>('POST', `/databases/${id}/query`, {})
      expect(Object.values(page.rows[0]!.properties)).toContain('Köln')
    }

    const { id } = await database(await spaceFor(), 'Refused')
    const refused: [Buffer, string?][] = [
      // The same town as old DOS programs write it, and a file that is not what the request says.
      [Buffer.from([...Buffer.from('Title\nK'), 0x94, ...Buffer.from('ln\n')])],
      [Buffer.from(CSV, 'latin1'), 'charset=utf-8'],
    ]
    for (const [file, charset] of refused) {
      const { status, body } = await load(owner, id, file, { type: charset ? `text/csv; ${charset}` : 'text/csv' })
      expect(status).toBe(400)
      expect(body.error).toMatchObject({ details: { csv: 'encoding' } })
      expect(body.error.message).toContain('CSV UTF-8')
    }
    expect(await rowsOf(id)).toEqual([])
  })

  it('cuts long text without breaking characters', async () => {
    const { tasks } = await world()
    const long = `${'a'.repeat(1999)}😀`
    const result = await imported(
      editor,
      tasks.id,
      `Title,Note,Kind\r\n${long},${'b'.repeat(9999)}😀,${'c'.repeat(199)}😀`,
    )
    expect(result.rows[0]!.problems.map((p) => p.column)).toEqual(['Title', 'Note'])
    expect((await rowsOf(tasks.id)).at(-1)!.title).toBe('a'.repeat(1999))
  })
})
