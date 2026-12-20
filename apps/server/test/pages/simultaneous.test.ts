import type { AccessInfo, Database, Grant, Page, Role, TreeNode } from '@twigpage/schema/api'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type TreeTest, treeTest } from './helpers.ts'

const TREE_LOCK = 7318240002
const within = <T>(ms: number, what: string, promise: Promise<T>): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} did not end within ${ms} ms`)), ms)),
  ])
const grant = (user: TestUser, role: Role): Grant => ({ subject: { kind: 'user', id: user.id }, role })

/** Requests that meet each other on locks, connections and grants. */
describe('simultaneous requests', () => {
  let t: TreeTest
  let other: TestUser
  beforeAll(async () => {
    t = await treeTest({ real: true, config: { DATABASE_POOL_SIZE: '10' } })
    other = await t.app.user('Other')
  })
  afterAll(() => t.close())

  /** Holds a lock from outside the application until `release`. */
  async function hold(query: string, values: unknown[] = []): Promise<() => Promise<void>> {
    const client = new pg.Client({ connectionString: t.app.config.DATABASE_URL })
    await client.connect()
    await client.query('begin')
    await client.query(query, values)
    return async () => {
      await client.query('commit')
      await client.end()
    }
  }
  const waiting = async (count: number) => {
    const client = new pg.Client({ connectionString: t.app.config.DATABASE_URL })
    await client.connect()
    try {
      for (let i = 0; i < 500; i++) {
        const { rows } = await client.query(
          `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
        )
        if (rows[0].n >= count) return
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error('Nobody waits')
    } finally {
      await client.end()
    }
  }

  it('goes on when more people change the tree at once than there are database connections', async () => {
    const source = await t.page('Source', null, { markdown: 'Some text' })
    const copies = Promise.all(
      Array.from({ length: 24 }, () => t.owner.request('POST', `/pages/${source.id}/duplicate`, {})),
    )
    const replies = await within(20_000, 'Duplicating', copies)
    expect(replies.map((reply) => reply.status)).toEqual(Array(24).fill(200))
  })

  it('never mixes the grants of two people who save them at the same time', async () => {
    for (let round = 0; round < 10; round++) {
      const space = await t.app.space({ [t.owner.id]: 'full', [other.id]: 'full' }, `Grants${round}`)
      const people = await Promise.all([0, 1].map((i) => t.app.user(`G${round}x${i}`)))
      const wanted = people.map((person) => [grant(t.owner, 'full'), grant(other, 'full'), grant(person, 'edit')])
      const replies = await Promise.all([
        t.owner.request<AccessInfo>('PUT', `/spaces/${space}/grants`, { grants: wanted[0] }),
        other.request<AccessInfo>('PUT', `/spaces/${space}/grants`, { grants: wanted[1] }),
      ])
      expect(replies.map((reply) => reply.status)).toEqual([200, 200])
      const { grants } = await t.owner.ok<AccessInfo>('GET', `/spaces/${space}/grants`)
      expect(grants).toHaveLength(3)
    }
  })

  it('lets nobody save grants with a right that was withdrawn while the request waited', async () => {
    const page = await t.page('Contested')
    await t.owner.ok('PUT', `/pages/${page.id}/grants`, { grants: [grant(t.owner, 'full'), grant(other, 'full')] })
    const release = await hold('select pg_advisory_xact_lock($1)', [TREE_LOCK])
    const withdraw = t.owner.request('PUT', `/pages/${page.id}/grants`, { grants: [grant(t.owner, 'full')] })
    await waiting(1)
    const late = other.request('PUT', `/pages/${page.id}/grants`, { grants: [grant(other, 'full')] })
    await waiting(2)
    await release()
    expect((await withdraw).status).toBe(200)
    expect((await late).status).toBe(404)
    const { grants } = await t.owner.ok<AccessInfo>('GET', `/pages/${page.id}/grants`)
    expect(grants.map((g) => g.name)).toEqual(['Owner'])
  })

  it('keeps a change of the access that is saved while an administrator takes access', async () => {
    const admin = await t.app.user('Admin', { admin: true })
    const space = await t.app.space({ [t.owner.id]: 'full' }, 'Taken over')
    const release = await hold('select pg_advisory_xact_lock($1)', [TREE_LOCK])
    const saved = t.owner.request('PUT', `/spaces/${space}/grants`, {
      grants: [grant(t.owner, 'full'), grant(other, 'edit')],
    })
    await waiting(1)
    const taken = admin.request('POST', '/admin/access', { targetId: space })
    await waiting(2)
    await release()
    expect((await saved).status).toBe(200)
    expect((await taken).status).toBe(200)
    const { grants } = await t.owner.ok<AccessInfo>('GET', `/spaces/${space}/grants`)
    expect(grants.map((g) => g.name).sort()).toEqual(['Admin', 'Other', 'Owner'])
  })

  it('deletes a tree while blocks move between its pages', async () => {
    for (const [from, to] of [
      [0, 1],
      [1, 0],
    ] as const) {
      const parent = await t.page(`Busy${from}`)
      const children: Page[] = []
      for (let i = 0; i < 2; i++) children.push(await t.page(`Child${i}`, parent.id, { markdown: 'One\n\nTwo' }))
      const { blocks } = await t.owner.ok<{ blocks: { id: string }[] }>(
        'GET',
        `/pages/${children[from]!.id}/content?format=blocks`,
      )
      // Both wait for the target page: the deletion first, then the move, which holds the other page already.
      const release = await hold('select 1 from pages where id = $1 for update', [children[to]!.id])
      const deleted = t.owner.request('DELETE', `/pages/${parent.id}`)
      await waiting(1)
      const moved = t.owner.request('POST', `/pages/${children[from]!.id}/move-blocks`, {
        blockIds: [blocks[0]!.id],
        targetPageId: children[to]!.id,
      })
      await waiting(2)
      await release()
      expect((await deleted).status).toBe(200)
      expect([200, 404]).toContain((await moved).status)
    }
  })

  it('answers when a row is changed and deleted while somebody moves it', async () => {
    const database = await t.owner.ok<Database>('POST', '/databases', {
      spaceId: t.spaceId,
      parentId: null,
      title: 'Tasks',
      properties: [{ name: 'Note', type: 'text', config: {} }],
    })
    const note = database.properties.find((p) => p.name === 'Note')!.id
    const row = await t.page('Row', database.id)
    const release = await hold('select pg_advisory_xact_lock($1)', [TREE_LOCK])
    const moved = t.owner.request('POST', `/pages/${row.id}/move`, {
      spaceId: t.spaceId,
      parentId: database.id,
      after: null,
    })
    await waiting(1)
    const changed = t.owner.request('POST', `/databases/${database.id}/rows/bulk`, {
      rows: [{ pageId: row.id, change: { set: { [note]: 'x' } }, delete: true }],
    })
    await waiting(2)
    await release()
    expect((await moved).status).toBe(200)
    expect((await changed).status).toBe(200)
  })

  it('copies a page whose title has the greatest length', async () => {
    const space = await t.app.space({ [t.owner.id]: 'full' })
    const page = await t.page('x'.repeat(2000), null, { spaceId: space })
    const copy = await t.owner.ok<Page>('POST', `/pages/${page.id}/duplicate`, {})
    expect(copy.title).toHaveLength(2000)
    expect(copy.title.endsWith(' (copy)')).toBe(true)
    expect(await t.owner.ok<TreeNode[]>('GET', `/spaces/${space}/tree`)).toHaveLength(2)
  })

  it('shows a restored template whose database is gone as a normal page', async () => {
    const space = await t.app.space({ [t.owner.id]: 'full' })
    const database = await t.owner.ok<{ id: string }>('POST', '/databases', {
      spaceId: space,
      parentId: null,
      title: 'Minutes',
    })
    const template = await t.owner.ok<{ id: string }>('POST', `/databases/${database.id}/templates`, {
      title: 'Weekly',
    })
    await t.owner.ok('DELETE', `/pages/${template.id}`)
    await t.owner.ok('DELETE', `/pages/${database.id}`)
    await t.owner.ok('POST', `/pages/${template.id}/restore`)
    const tree = await t.owner.ok<TreeNode[]>('GET', `/spaces/${space}/tree`)
    expect(tree.map((node) => node.title)).toEqual(['Weekly'])
  })
})
