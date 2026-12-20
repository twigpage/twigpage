import type { Database, RowResult } from '@twigpage/schema/api'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newId } from '../../src/core/ids.ts'
import type { TestApp, TestUser } from '../harness.ts'
import { type DbTest, dbTest, option } from './support.ts'

/**
 * A client that gets no answer cannot know whether its change was saved, and sends it again. With the same
 * `Idempotency-Key` that must not undo what somebody else has written in between.
 */
describe('a change that is sent again', () => {
  let t: DbTest
  let ben: TestUser
  let database: Database
  let notes: string
  let tags: string

  beforeAll(async () => {
    t = await dbTest()
    ben = await t.app.user('Ben')
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: ben.id, role: 'edit' })
      .execute()
    database = await t.database('Tasks', [
      { name: 'Notes', type: 'text', config: {} },
      { name: 'Tags', type: 'multi_select', config: { options: [option('Red', 'red00001')] } },
    ])
    notes = database.properties.find((p) => p.name === 'Notes')!.id
    tags = database.properties.find((p) => p.name === 'Tags')!.id
  })
  afterAll(() => t.close())

  async function send<T>(
    method: 'PATCH' | 'POST',
    path: string,
    key: string,
    body: object,
    { user = t.owner, app = t.app }: { user?: TestUser; app?: TestApp } = {},
  ) {
    const response = await app.http.inject({
      method,
      url: `/api/v1${path}`,
      headers: {
        cookie: user.cookie,
        'x-csrf-token': user.csrfToken,
        'content-type': 'application/json',
        'idempotency-key': key,
      },
      payload: JSON.stringify(body),
    })
    return { status: response.statusCode, body: response.json() as T }
  }
  const valuesOf = async (rowId: string) =>
    (await t.query(database.id, { limit: 500 })).rows.find((row) => row.id === rowId)!.properties

  it('leaves a value that somebody else has written since, and shows it in the answer', async () => {
    const row = await t.row(database.id, 'Row')
    const mine = { set: { [notes]: 'mine' } }
    const key = newId()
    const first = await send<RowResult>('PATCH', `/pages/${row}/properties`, key, mine)
    expect(first.body.row.properties[notes]).toBe('mine')
    await t.change(row, { set: { [notes]: 'newer' } }, ben)

    const again = await send<RowResult>('PATCH', `/pages/${row}/properties`, key, mine)
    expect([again.status, again.body.row.properties[notes]]).toEqual([200, 'newer'])
    expect((await valuesOf(row))[notes]).toBe('newer')
    // A new change with the same value is a new change.
    await send('PATCH', `/pages/${row}/properties`, newId(), mine)
    expect((await valuesOf(row))[notes]).toBe('mine')
  })

  it('does not add again what somebody else has removed since', async () => {
    const row = await t.row(database.id, 'Row')
    const add = { add: { [tags]: ['red00001'] } }
    const key = newId()
    await send('PATCH', `/pages/${row}/properties`, key, add)
    await t.change(row, { remove: { [tags]: ['red00001'] } }, ben)
    await send('PATCH', `/pages/${row}/properties`, key, add)
    expect((await valuesOf(row))[tags] ?? null).toBeNull()
  })

  it('holds for titles and for many rows at once', async () => {
    const rows = [await t.row(database.id, 'One'), await t.row(database.id, 'Two')]
    const title = newId()
    await send('PATCH', `/pages/${rows[0]}`, title, { title: 'mine' })
    await ben.ok('PATCH', `/pages/${rows[0]}`, { title: 'newer' })
    const again = await send<{ title: string }>('PATCH', `/pages/${rows[0]}`, title, { title: 'mine' })
    expect(again.body.title).toBe('newer')

    const bulk = { rows: rows.map((pageId) => ({ pageId, change: { set: { [notes]: 'pasted' } } })) }
    const key = newId()
    expect((await send('POST', `/databases/${database.id}/rows/bulk`, key, bulk)).body).toEqual({
      changed: 2,
      deleted: 0,
    })
    await t.change(rows[1]!, { set: { [notes]: 'newer' } }, ben)
    expect((await send('POST', `/databases/${database.id}/rows/bulk`, key, bulk)).body).toEqual({
      changed: 0,
      deleted: 0,
    })
    expect([(await valuesOf(rows[0]!))[notes], (await valuesOf(rows[1]!))[notes]]).toEqual(['pasted', 'newer'])
  })

  it('is made if the first attempt was refused, or if another person used the key', async () => {
    const row = await t.row(database.id, 'Row')
    const key = newId()
    expect((await send('PATCH', `/pages/${row}/properties`, key, { set: { [notes]: 5 } })).status).toBe(400)
    await send('PATCH', `/pages/${row}/properties`, key, { set: { [notes]: 'right' } })
    expect((await valuesOf(row))[notes]).toBe('right')
    await send('PATCH', `/pages/${row}/properties`, key, { set: { [notes]: 'from Ben' } }, { user: ben })
    expect((await valuesOf(row))[notes]).toBe('from Ben')
    expect((await send('PATCH', `/pages/${row}/properties`, 'not a key', {})).status).toBe(400)
  })

  it('is made once when both attempts run at the same time in two processes', async () => {
    const row = await t.row(database.id, 'Row')
    const second = await t.app.restart()
    // The database shows one transaction the same list of waiting requests again and again: a second connection counts.
    const [outside, counter] = [1, 2].map(() => new pg.Client({ connectionString: t.app.config.DATABASE_URL }))
    await Promise.all([outside!.connect(), counter!.connect()])
    const waiting = async () =>
      (
        await counter!.query(
          `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
        )
      ).rows[0].n as number
    try {
      await outside!.query('begin')
      await outside!.query('select 1 from pages where id = $1 for update', [row])
      const key = newId()
      const path = `/pages/${row}/properties`
      const both = [
        send<RowResult>('PATCH', path, key, { set: { [notes]: 'once' } }),
        send<RowResult>('PATCH', path, key, { set: { [notes]: 'once' } }, { app: second }),
      ]
      for (let i = 0; i < 500 && (await waiting()) < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10))
      expect(await waiting()).toBe(2)
      await outside!.query('commit')
      const answers = await Promise.all(both)
      expect(answers.map((answer) => [answer.status, answer.body.row.properties[notes]])).toEqual([
        [200, 'once'],
        [200, 'once'],
      ])
      const log = await t.owner.ok<{ items: { field: string }[] }>('GET', `/pages/${row}/property-log`)
      expect(log.items.filter((item) => item.field === notes)).toHaveLength(1)
    } finally {
      await Promise.all([outside!.end(), counter!.end()])
      await second.stop()
    }
  })
})
