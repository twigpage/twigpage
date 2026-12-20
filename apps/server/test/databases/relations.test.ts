import { type Database, ROLLUP_FUNCTIONS, type RollupFunction } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type DbTest, dbTest, option } from './support.ts'

describe('relations and rollups', () => {
  let t: DbTest
  let projects: Database
  let tasks: Database
  let editor: TestUser
  let outsider: TestUser

  const propId = (database: Database, name: string) => database.properties.find((p) => p.name === name)!.id
  const reload = async (database: Database) => t.owner.ok<Database>('GET', `/databases/${database.id}`)
  const values = async (databaseId: string, rowId: string, field: string, as = t.owner) => {
    const result = await t.query(databaseId, { limit: 500 }, as)
    return result.rows.find((row) => row.id === rowId)?.properties[field]
  }

  beforeAll(async () => {
    t = await dbTest()
    editor = await t.app.user('Editor')
    outsider = await t.app.user('Outsider')
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: editor.id, role: 'edit' })
      .execute()
    projects = await t.database('Projects', [
      { name: 'Budget', type: 'number', config: {} },
      { name: 'Done', type: 'checkbox', config: {} },
      { name: 'Due', type: 'date', config: {} },
      { name: 'Tags', type: 'multi_select', config: { options: [option('Red', 'tagr'), option('Blue', 'tagb')] } },
    ])
    tasks = await t.database('Tasks')
  })
  afterAll(() => t.close())

  it('stores a two-way relation once and reads it from both sides', async () => {
    const created = await t.property(tasks.id, {
      name: 'Project',
      type: 'relation',
      config: { databaseId: projects.id },
      inverseName: 'Tasks',
    })
    tasks = await reload(tasks)
    projects = await reload(projects)
    const inverse = propId(projects, 'Tasks')
    expect(created.type === 'relation' && created.config.inverseId).toBe(inverse)
    const p1 = await t.row(projects.id, 'Alpha')
    const p2 = await t.row(projects.id, 'Beta')
    const task = await t.row(tasks.id, 'Write', { [created.id]: [p1, p2] })
    expect(await values(projects.id, p1, inverse)).toEqual([task])
    // From the other side: removing the task from Beta changes the task.
    await t.change(p2, { remove: { [inverse]: [task] } })
    expect(await values(tasks.id, task, created.id)).toEqual([p1])
    const { count } = await t.app.ctx.db
      .selectFrom('relations')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirstOrThrow()
    expect(Number(count)).toBe(1)
    const log = await t.owner.ok('GET', `/pages/${p2}/property-log`)
    expect(log.items[0]).toMatchObject({ field: inverse, oldValue: [task], newValue: [] })
  })

  it('needs edit on both databases for a two-way relation and view for a one-way one', async () => {
    const hidden = await t.app.space({ [t.owner.id]: 'full', [editor.id]: 'view' }, 'Other space')
    const foreign = await t.owner.ok<Database>('POST', '/databases', {
      spaceId: hidden,
      parentId: null,
      title: 'Foreign',
    })
    const twoWay = { name: 'Foreign', type: 'relation', config: { databaseId: foreign.id }, inverseName: 'Back' }
    expect((await editor.request('POST', `/databases/${tasks.id}/properties`, twoWay)).status).toBe(403)
    const oneWay = { name: 'Foreign one way', type: 'relation', config: { databaseId: foreign.id } }
    expect((await editor.request('POST', `/databases/${tasks.id}/properties`, oneWay)).status).toBe(200)
    expect((await outsider.request('POST', `/databases/${tasks.id}/properties`, oneWay)).status).toBe(404)
  })

  it('leaves out pages the reader may not see, from values, counts and rollups', async () => {
    const relation = propId(tasks, 'Project')
    const budgets = await t.property(tasks.id, {
      name: 'Budget sum',
      type: 'rollup',
      config: { relationId: relation, propertyId: propId(projects, 'Budget'), function: 'sum' },
    })
    const count = await t.property(tasks.id, {
      name: 'Projects',
      type: 'rollup',
      config: { relationId: relation, propertyId: 'title', function: 'count' },
    })
    const open = await t.row(projects.id, 'Open', { [propId(projects, 'Budget')]: 10 })
    const secret = await t.row(projects.id, 'Secret', { [propId(projects, 'Budget')]: 1000 })
    await t.owner.ok('PUT', `/pages/${secret}/grants`, {
      grants: [{ subject: { kind: 'user', id: t.owner.id }, role: 'full' }],
    })
    const task = await t.row(tasks.id, 'Mixed', { [relation]: [open, secret] })
    const asEditor = await t.query(tasks.id, { limit: 500 }, editor)
    const row = asEditor.rows.find((r) => r.id === task)!
    expect(row.properties[relation]).toEqual([open])
    expect(asEditor.pages[secret]).toBeUndefined()
    expect(row.properties[budgets.id]).toEqual({ kind: 'number', value: 10 })
    expect(row.properties[count.id]).toEqual({ kind: 'number', value: 1 })
    const asOwner = (await t.query(tasks.id, { limit: 500 })).rows.find((r) => r.id === task)!
    expect(asOwner.properties[budgets.id]).toEqual({ kind: 'number', value: 1010 })
    // The editor cannot link the hidden page, and replacing the visible links keeps the hidden one.
    const refused = await editor.request('PATCH', `/pages/${task}/properties`, { add: { [relation]: [secret] } })
    expect(refused.status).toBe(400)
    await t.change(task, { set: { [relation]: [] } }, editor)
    expect(await values(tasks.id, task, relation)).toEqual([secret])
    // Filters count only visible links.
    const filtered = await t.query(
      tasks.id,
      { filter: { kind: 'condition', field: relation, operator: 'is_empty', value: null } },
      editor,
    )
    expect(filtered.rows.map((r) => r.id)).toContain(task)
    const byRollup = await t.query(
      tasks.id,
      { filter: { kind: 'condition', field: budgets.id, operator: 'greater', value: 100 } },
      editor,
    )
    expect(byRollup.rows.map((r) => r.id)).not.toContain(task)
  })

  it('logs links without pages the reader may not see, also when the row has left its database', async () => {
    const relation = propId(tasks, 'Project')
    const tags = await t.property(tasks.id, {
      name: 'Labels',
      type: 'multi_select',
      config: { options: [option('New', 'labn')] },
    })
    const open = await t.row(projects.id, 'Open to all')
    const secret = await t.row(projects.id, 'Not for all')
    await t.owner.ok('PUT', `/pages/${secret}/grants`, {
      grants: [{ subject: { kind: 'user', id: t.owner.id }, role: 'full' }],
    })
    const task = await t.row(tasks.id, 'Leaves', { [relation]: [open, secret], [tags.id]: ['labn'] })
    const log = async (as: TestUser) => {
      const { items } = await as.ok<{ items: { field: string; newValue: unknown }[] }>(
        'GET',
        `/pages/${task}/property-log`,
      )
      return Object.fromEntries(items.map((item) => [item.field, item.newValue]))
    }
    const visible = { [relation]: [open], [tags.id]: ['labn'] }
    const all = { [relation]: [open, secret], [tags.id]: ['labn'] }
    expect(await log(editor)).toMatchObject(visible)
    await t.owner.ok('POST', `/pages/${task}/move`, { spaceId: t.spaceId, parentId: null, after: null })
    expect(await log(editor)).toMatchObject(visible)
    expect(await log(t.owner)).toMatchObject(all)
    // Whatever becomes of the property: its old links stay links to pages.
    await t.owner.ok('POST', `/pages/${task}/move`, { spaceId: t.spaceId, parentId: tasks.id, after: null })
    const lone = await t.property(tasks.id, { name: 'Lone', type: 'relation', config: { databaseId: projects.id } })
    await t.change(task, { set: { [lone.id]: [open, secret] } })
    await t.owner.ok('PATCH', `/databases/${tasks.id}/properties/${lone.id}`, {
      definition: { type: 'text', config: {} },
      confirmLoss: true,
    })
    const entries = await editor.ok<{ items: unknown[] }>('GET', `/pages/${task}/property-log`)
    expect(JSON.stringify(entries.items)).not.toContain(secret)
  })

  it('hides links to deleted pages and shows them again after a restore', async () => {
    const relation = propId(tasks, 'Project')
    const project = await t.row(projects.id, 'Temporary')
    const task = await t.row(tasks.id, 'Linked', { [relation]: [project] })
    await t.owner.ok('DELETE', `/pages/${project}`)
    expect(await values(tasks.id, task, relation)).toEqual([])
    await t.owner.ok('POST', `/pages/${project}/restore`)
    expect(await values(tasks.id, task, relation)).toEqual([project])
  })

  it('computes every rollup function', async () => {
    const relation = propId(tasks, 'Project')
    const budget = propId(projects, 'Budget')
    const done = propId(projects, 'Done')
    const due = propId(projects, 'Due')
    const tags = propId(projects, 'Tags')
    const a = await t.row(projects.id, 'R1', {
      [budget]: 1,
      [done]: true,
      [due]: { start: '2030-01-10', end: null },
      [tags]: ['tagr'],
    })
    const b = await t.row(projects.id, 'R2', {
      [budget]: 3,
      [due]: { start: '2030-01-01', end: null },
      [tags]: ['tagr', 'tagb'],
    })
    const c = await t.row(projects.id, 'R3', { [budget]: 8 })
    const d = await t.row(projects.id, 'R4')
    const task = await t.row(tasks.id, 'Rollups', { [relation]: [a, b, c, d] })
    const target: Record<RollupFunction, string> = {
      show_original: budget,
      show_unique: tags,
      count: 'title',
      count_values: tags,
      count_unique: tags,
      count_empty: budget,
      percent_empty: budget,
      percent_not_empty: budget,
      checked: done,
      unchecked: done,
      percent_checked: done,
      sum: budget,
      average: budget,
      median: budget,
      min: budget,
      max: budget,
      range: budget,
      earliest: due,
      latest: due,
    }
    const expected: Record<RollupFunction, unknown> = {
      show_original: { kind: 'list', values: [1, 3, 8] },
      show_unique: { kind: 'list', values: expect.arrayContaining(['tagr', 'tagb']) },
      count: { kind: 'number', value: 4 },
      count_values: { kind: 'number', value: 3 },
      count_unique: { kind: 'number', value: 2 },
      count_empty: { kind: 'number', value: 1 },
      percent_empty: { kind: 'number', value: 25 },
      percent_not_empty: { kind: 'number', value: 75 },
      checked: { kind: 'number', value: 1 },
      unchecked: { kind: 'number', value: 3 },
      percent_checked: { kind: 'number', value: 25 },
      sum: { kind: 'number', value: 12 },
      average: { kind: 'number', value: 4 },
      median: { kind: 'number', value: 3 },
      min: { kind: 'number', value: 1 },
      max: { kind: 'number', value: 8 },
      range: { kind: 'number', value: 7 },
      earliest: { kind: 'date', value: { start: '2030-01-01', end: null } },
      latest: { kind: 'date', value: { start: '2030-01-10', end: null } },
    }
    const ids: Record<string, string> = {}
    for (const fn of ROLLUP_FUNCTIONS) {
      const created = await t.property(tasks.id, {
        name: `Rollup ${fn}`,
        type: 'rollup',
        config: { relationId: relation, propertyId: target[fn], function: fn },
      })
      ids[fn] = created.id
    }
    const row = (await t.query(tasks.id, { limit: 500 })).rows.find((r) => r.id === task)!
    for (const fn of ROLLUP_FUNCTIONS) expect(row.properties[ids[fn]!], fn).toEqual(expected[fn])
    // Sorting and filtering by a rollup number.
    const sorted = await t.query(tasks.id, {
      sorts: [{ field: ids.sum!, direction: 'desc' }],
      filter: { kind: 'condition', field: ids.count!, operator: 'greater_or_equal', value: 4 },
    })
    expect(sorted.rows[0]!.id).toBe(task)
    const any = await t.query(tasks.id, {
      filter: { kind: 'condition', field: ids.show_unique!, operator: 'any_of', value: ['tagb'] },
    })
    expect(any.rows.map((r) => r.id)).toEqual([task])
    // A rollup that does not fit its target is refused.
    const wrong = await t.owner.request('POST', `/databases/${tasks.id}/properties`, {
      name: 'Bad',
      type: 'rollup',
      config: { relationId: relation, propertyId: tags, function: 'sum' },
    })
    expect(wrong.status).toBe(400)
  })

  it('makes sub-items with a parent relation, without loops', async () => {
    const parent = await t.property(tasks.id, {
      name: 'Parent',
      type: 'relation',
      config: { databaseId: tasks.id, role: 'parent', single: true },
      inverseName: 'Sub-items',
    })
    tasks = await reload(tasks)
    const children = propId(tasks, 'Sub-items')
    const top = await t.row(tasks.id, 'Top')
    const mid = await t.row(tasks.id, 'Mid', { [parent.id]: [top] })
    const leaf = await t.row(tasks.id, 'Leaf', { [parent.id]: [mid] })
    expect(await values(tasks.id, top, children)).toEqual([mid])
    // A loop is refused from both sides.
    expect((await t.owner.request('PATCH', `/pages/${top}/properties`, { set: { [parent.id]: [leaf] } })).status).toBe(
      400,
    )
    expect((await t.owner.request('PATCH', `/pages/${leaf}/properties`, { add: { [children]: [top] } })).status).toBe(
      400,
    )
    expect((await t.owner.request('PATCH', `/pages/${top}/properties`, { set: { [parent.id]: [top] } })).status).toBe(
      400,
    )
    // Single: a new parent replaces the old one, also when set from the children side.
    const other = await t.row(tasks.id, 'Other')
    await t.change(other, { add: { [children]: [leaf] } })
    expect(await values(tasks.id, leaf, parent.id)).toEqual([other])
    expect(await values(tasks.id, mid, children)).toEqual([])
    // Nested queries.
    const topLevel = await t.query(tasks.id, { parentRowId: null, limit: 500 })
    const ids = topLevel.rows.map((r) => r.id)
    expect(ids).toContain(top)
    expect(ids).not.toContain(mid)
    expect(topLevel.rows.find((r) => r.id === top)!.childCount).toBe(1)
    const below = await t.query(tasks.id, { parentRowId: top })
    expect(below.rows.map((r) => r.id)).toEqual([mid])
    // A hidden parent does not hide its child.
    await t.owner.ok('PUT', `/pages/${other}/grants`, {
      grants: [{ subject: { kind: 'user', id: t.owner.id }, role: 'full' }],
    })
    const forEditor = await t.query(tasks.id, { parentRowId: null, limit: 500 }, editor)
    expect(forEditor.rows.map((r) => r.id)).toContain(leaf)
    expect(forEditor.rows.map((r) => r.id)).not.toContain(other)
  })

  it('makes dependencies with blocked_by and blocking', async () => {
    const blockedBy = await t.property(tasks.id, {
      name: 'Blocked by',
      type: 'relation',
      config: { databaseId: tasks.id, role: 'blocked_by' },
      inverseName: 'Blocking',
    })
    tasks = await reload(tasks)
    const blocking = propId(tasks, 'Blocking')
    const first = await t.row(tasks.id, 'First')
    const second = await t.row(tasks.id, 'Second', { [blockedBy.id]: [first] })
    expect(await values(tasks.id, first, blocking)).toEqual([second])
    const config = tasks.properties.find((p) => p.id === blocking)!
    expect(config.type === 'relation' && config.config.role).toBe('blocking')
  })
})
