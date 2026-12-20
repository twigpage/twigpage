import type { Database } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type DbTest, dbTest, option } from './support.ts'

/** What an error about a property tells people who may not see the database or the row. */
describe('errors and hidden databases', () => {
  const MISSING = '01900000-0000-7000-8000-000000000000'
  let t: DbTest
  let database: Database
  let guest: TestUser
  let outsider: TestUser
  let shared: string
  let hidden: string
  const id = (name: string) => database.properties.find((property) => property.name === name)!.id

  beforeAll(async () => {
    t = await dbTest()
    guest = await t.app.user('Gina Guest')
    outsider = await t.app.user('Otto Outsider')
    const options = [option('Dismissal', 'aaaa'), option('Promotion', 'bbbb')]
    database = await t.database('Staff', [
      { name: 'Plan', type: 'select', config: { options } },
      { name: 'Plans', type: 'multi_select', config: { options } },
      { name: 'Salary', type: 'number', config: {} },
      { name: 'Since', type: 'created_time', config: {} },
    ])
    const partner = {
      name: 'Partner',
      type: 'relation',
      config: { databaseId: database.id, role: 'parent', single: true },
    }
    await t.owner.ok('POST', `/databases/${database.id}/properties`, partner)
    database = await t.owner.ok('GET', `/databases/${database.id}`)
    shared = await t.row(database.id, 'Shared row')
    hidden = await t.row(database.id, 'Hidden row')
    const grant = (user: TestUser, role: string) => ({ subject: { kind: 'user', id: user.id }, role })
    await t.owner.ok('PUT', `/pages/${shared}/grants`, { grants: [grant(t.owner, 'full'), grant(guest, 'edit')] })
  })
  afterAll(() => t.close())

  it('do not name properties or options to somebody who only sees the row', async () => {
    expect((await guest.request('GET', `/databases/${database.id}`)).status).toBe(404)
    const wrong = [
      { set: { [id('Plan')]: 'x' } },
      { set: { [id('Plans')]: ['x'] } },
      { add: { [id('Plans')]: ['x'] } },
      { add: { [id('Salary')]: ['x'] } },
      { set: { [id('Salary')]: 'much' } },
      { set: { [id('Since')]: '2030-01-01' } },
      { set: { [id('Partner')]: [MISSING] } },
      { set: { [id('Partner')]: [shared] } },
      { set: { zzzz: 1 } },
    ]
    for (const change of wrong) {
      const { status, body } = await guest.request('PATCH', `/pages/${shared}/properties`, change)
      expect(status, JSON.stringify(change)).toBe(400)
      expect(JSON.stringify(body)).not.toMatch(/Dismissal|Promotion|Plan|Salary|Since|Partner|aaaa|bbbb/)
    }
    const right = await guest.request('PATCH', `/pages/${shared}/properties`, { set: { [id('Plan')]: 'bbbb' } })
    expect(right.status).toBe(200)
  })

  it('name them to people who see the database', async () => {
    const { body } = await t.owner.request('PATCH', `/pages/${shared}/properties`, { set: { [id('Plan')]: 'x' } })
    expect(body.error.message).toBe('Plan: "x" is no option id. Options: Dismissal (aaaa), Promotion (bbbb).')
  })

  it('are kept out of the log of a row', async () => {
    const row = await t.row(database.id, 'Logged row')
    const grant = (user: TestUser, role: string) => ({ subject: { kind: 'user', id: user.id }, role })
    await t.owner.ok('PUT', `/pages/${row}/grants`, { grants: [grant(t.owner, 'full'), grant(guest, 'view')] })
    const rename = (title: string) => t.change(row, { set: { title } })
    await rename('Renamed')
    await t.change(row, { set: { [id('Plan')]: 'aaaa', [id('Salary')]: 4711, [id('Partner')]: [hidden] } })
    await t.change(row, { add: { [id('Plans')]: ['bbbb'] } })
    await rename('Renamed again')
    const log = async (as: TestUser) => {
      const items: { field: string; newValue: unknown }[] = []
      let cursor = ''
      do {
        const page = await as.ok('GET', `/pages/${row}/property-log?limit=1${cursor && `&cursor=${cursor}`}`)
        items.push(...page.items)
        cursor = page.nextCursor ?? ''
      } while (cursor)
      return items
    }
    // With pages of one entry: the hidden ones leave no gaps that could be counted.
    const check = async () => {
      const seen = await log(guest)
      expect(new Set(seen.map((item) => item.field))).toEqual(new Set(['title']))
      expect(seen[0]!.newValue).toBe('Renamed again')
      expect(JSON.stringify(seen)).not.toMatch(/Plan|Salary|Partner|aaaa|bbbb|4711/)
      expect(JSON.stringify(seen)).not.toContain(hidden)
      const all = new Map((await log(t.owner)).map((item) => [item.field, item.newValue]))
      expect([...all.keys()].sort()).toEqual(
        ['title', ...['Plan', 'Plans', 'Salary', 'Partner'].map((name) => id(name))].sort(),
      )
      expect(all.get(id('Partner'))).toEqual([hidden])
    }
    await check()
    // Also once the row is a page of its own, and in another database that the guest may see.
    const move = (parentId: string | null) =>
      t.owner.ok('POST', `/pages/${row}/move`, { spaceId: t.spaceId, parentId, after: null })
    await move(null)
    await check()
    const open = await t.database('Open to the guest')
    await t.owner.ok('PUT', `/pages/${open.id}/grants`, { grants: [grant(t.owner, 'full'), grant(guest, 'view')] })
    await move(open.id)
    await check()
  })

  it('are the same for a hidden row as for a missing one', async () => {
    const answers = async (pageId: string) => {
      const out = []
      for (const change of [{ set: { zzzzzzzz: 1 } }, { set: { [id('Plan')]: 'x' } }, { set: 5 }, {}]) {
        const { status, body } = await outsider.request('PATCH', `/pages/${pageId}/properties`, change)
        out.push(status, body.error.message)
      }
      return out
    }
    expect(await answers(hidden)).toEqual(await answers(MISSING))
    expect((await answers(hidden))[0]).toBe(404)
  })

  it('are the same in a change of many rows', async () => {
    const viewer = await t.app.user('Viewer')
    const grant = (user: TestUser, role: string) => ({ subject: { kind: 'user', id: user.id }, role })
    await t.owner.ok('PUT', `/pages/${database.id}/grants`, { grants: [grant(t.owner, 'full'), grant(viewer, 'edit')] })
    await t.owner.ok('PUT', `/pages/${hidden}/grants`, { grants: [grant(t.owner, 'full')] })
    for (const row of [{}, { change: { set: { zzzzzzzz: 1 } } }, { change: 5 }, { delete: true }]) {
      const ask = async (pageId: string) => {
        const { status, body } = await viewer.request('POST', `/databases/${database.id}/rows/bulk`, {
          rows: [{ pageId, ...row }],
        })
        return [status, body.error?.message]
      }
      expect(await ask(hidden), JSON.stringify(row)).toEqual(await ask(MISSING))
    }
  })
})
