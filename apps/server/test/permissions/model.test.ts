import { type Grant, ROLES, type Role, type TreeNode } from '@twigpage/schema/api'
import fc from 'fast-check'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Actor } from '../../src/core/actor.ts'
import { visible } from '../../src/permissions/index.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

/**
 * Random trees with random grants, moves, deletions and restores. After every step the stored access roots and what
 * each person sees are compared with a slow, obviously correct model, and the tree is checked for loops and orphans.
 * Repeat a failure with `TWIGPAGE_SEED=<seed>`; `TWIGPAGE_RUNS` sets the number of runs.
 */
const SEED = Number(process.env.TWIGPAGE_SEED ?? Math.floor(Math.random() * 2 ** 31))
const RUNS = Number(process.env.TWIGPAGE_RUNS ?? 25)

/** Subjects of grants: users 1 and 2, the group (user 3 is a member), everyone. User 0 always keeps full access. */
const SUBJECTS = ['u1', 'u2', 'group', 'everyone'] as const
type SubjectKey = (typeof SUBJECTS)[number] | 'u0'
const PEOPLE = ['u0', 'u1', 'u2', 'u3'] as const

interface ModelPage {
  id: string
  space: string
  parent: string | null
  restricted: boolean
  grants: Map<SubjectKey, Role>
  deleted: boolean
  deletedRoot: string | null
}

class Model {
  pages = new Map<string, ModelPage>()
  spaceGrants = new Map<string, Map<SubjectKey, Role>>()
  order: string[] = []

  accessRoot(page: ModelPage): string {
    if (page.restricted) return page.id
    return page.parent ? this.accessRoot(this.pages.get(page.parent)!) : page.space
  }
  grantsOf(target: string): Map<SubjectKey, Role> {
    return this.spaceGrants.get(target) ?? this.pages.get(target)!.grants
  }
  role(user: 'u0' | 'u1' | 'u2' | 'u3', page: ModelPage): Role | null {
    const grants = this.grantsOf(this.accessRoot(page))
    const keys: SubjectKey[] = ['everyone', user === 'u3' ? 'group' : user]
    const ranks = keys.flatMap((key) => (grants.has(key) ? [ROLES.indexOf(grants.get(key)!)] : []))
    return ranks.length ? ROLES[Math.max(...ranks)]! : null
  }
  visibleTo(user: 'u0' | 'u1' | 'u2' | 'u3'): string[] {
    return [...this.pages.values()].filter((p) => !p.deleted && this.role(user, p) !== null).map((p) => p.id)
  }
  children(id: string): ModelPage[] {
    return [...this.pages.values()].filter((p) => p.parent === id)
  }
  /** The page and everything below it. */
  subtree(id: string): ModelPage[] {
    const page = this.pages.get(id)!
    return [page, ...this.children(id).flatMap((child) => this.subtree(child.id))]
  }
  live(): ModelPage[] {
    return this.order.map((id) => this.pages.get(id)!).filter((p) => !p.deleted)
  }
  deleted(): ModelPage[] {
    return this.order.map((id) => this.pages.get(id)!).filter((p) => p.deleted)
  }
}

type Op =
  | { op: 'create'; parent: number; space: number }
  | { op: 'move'; page: number; parent: number; space: number }
  | { op: 'delete'; page: number }
  | { op: 'restore'; page: number }
  | { op: 'grant'; page: number; grants: [number, number][] }
  | { op: 'clear'; page: number }
  | { op: 'spaceGrant'; space: number; grants: [number, number][] }

const grantsArb = fc.uniqueArray(fc.tuple(fc.nat(SUBJECTS.length - 1), fc.nat(ROLES.length - 1)), {
  selector: ([subject]) => subject,
  maxLength: 4,
})
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ op: fc.constant('create'), parent: fc.nat(), space: fc.nat(1) }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant('move'), page: fc.nat(), parent: fc.nat(), space: fc.nat(1) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('delete'), page: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('restore'), page: fc.nat() }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant('grant'), page: fc.nat(), grants: grantsArb }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('clear'), page: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('spaceGrant'), space: fc.nat(1), grants: grantsArb }) },
)

describe('permissions against a reference model', () => {
  let app: TestApp
  let users: Record<'u0' | 'u1' | 'u2' | 'u3', TestUser>
  let groupId: string

  beforeAll(async () => {
    app = await createTestApp()
    groupId = await app.group('Random group')
    users = {
      u0: await app.user('U0'),
      u1: await app.user('U1'),
      u2: await app.user('U2'),
      u3: await app.user('U3', { groups: [groupId] }),
    }
    console.log(`Permission model seed: ${SEED} (repeat with TWIGPAGE_SEED=${SEED})`)
  })
  afterAll(() => app.close())

  const toGrants = (pairs: [number, number][]): { list: Grant[]; map: Map<SubjectKey, Role> } => {
    const map = new Map<SubjectKey, Role>([['u0', 'full']])
    for (const [s, r] of pairs) map.set(SUBJECTS[s]!, ROLES[r]!)
    const list = [...map].map(([key, role]): Grant => {
      if (key === 'everyone') return { subject: { kind: 'everyone' }, role }
      if (key === 'group') return { subject: { kind: 'group', id: groupId }, role }
      return { subject: { kind: 'user', id: users[key].id }, role }
    })
    return { list, map }
  }

  async function check(model: Model): Promise<void> {
    const ids = [...model.pages.keys()]
    if (ids.length === 0) return
    const rows = await app.ctx.db
      .selectFrom('pages')
      .select(['id', 'parent_id', 'space_id', 'access_root', 'deleted_at', 'deleted_root', 'restricted'])
      .where('id', 'in', ids)
      .execute()
    const stored = new Map(rows.map((row) => [row.id, row]))
    for (const page of model.pages.values()) {
      const row = stored.get(page.id)!
      expect({ id: page.id, parent: row.parent_id, space: row.space_id, deleted: row.deleted_at !== null }).toEqual({
        id: page.id,
        parent: page.parent,
        space: page.space,
        deleted: page.deleted,
      })
      expect(row.access_root, `access root of ${page.id}`).toBe(model.accessRoot(page))
      expect(row.restricted).toBe(page.restricted)
      // Tree invariants: no orphans, children in the space of their parent, nothing live below the trash.
      if (row.parent_id) {
        const parent = stored.get(row.parent_id)
        expect(parent, 'parent exists').toBeDefined()
        expect(parent!.space_id).toBe(row.space_id)
        if (parent!.deleted_at) expect(row.deleted_at, 'below a deleted page').not.toBeNull()
      }
      if (row.deleted_at) expect(stored.get(row.deleted_root!)?.deleted_at, 'deletion root').not.toBeNull()
    }
    // No loops: every chain of parents ends within the number of pages.
    for (const row of rows) {
      let current: string | null = row.id
      for (let steps = 0; current; steps++) {
        expect(steps, 'loop in the tree').toBeLessThanOrEqual(rows.length)
        current = stored.get(current)?.parent_id ?? null
      }
    }
    for (const [name, user] of Object.entries(users) as ['u0' | 'u1' | 'u2' | 'u3', TestUser][]) {
      const actor: Actor = user.actor
      const { rows: seen } = await sql<{ id: string }>`select id from pages
        where id = any(${ids}::uuid[]) and deleted_at is null and ${visible(actor)}`.execute(app.ctx.db)
      expect(seen.map((r) => r.id).sort(), `visible to ${name}`).toEqual(model.visibleTo(name).sort())
    }
  }

  /** Walks the trees as the app does and compares with the model, for one person. */
  async function checkTree(model: Model, spaces: string[], name: 'u0' | 'u1' | 'u2' | 'u3'): Promise<void> {
    const found: string[] = []
    for (const space of spaces) {
      const queue: (string | null)[] = [null]
      while (queue.length) {
        const parent = queue.shift()!
        const reply = await users[name].request<TreeNode[]>(
          'GET',
          `/spaces/${space}/tree${parent ? `?parentId=${parent}` : ''}`,
        )
        if (reply.status === 404 && parent === null) break
        expect(reply.status).toBe(200)
        for (const node of reply.body) {
          found.push(node.id)
          expect(node.role).toBe(model.role(name, model.pages.get(node.id)!))
          if (node.hasChildren) queue.push(node.id)
        }
      }
    }
    expect(found.sort(), `tree of ${name}`).toEqual(model.visibleTo(name).sort())
  }

  async function apply(model: Model, spaces: string[], op: Op): Promise<void> {
    const owner = users.u0
    const live = model.live()
    const pick = <T>(list: T[], n: number): T | undefined => (list.length ? list[n % list.length] : undefined)
    switch (op.op) {
      case 'create': {
        const parent = op.parent % (live.length + 1) === live.length ? undefined : pick(live, op.parent)
        const space = parent?.space ?? spaces[op.space]!
        const page = await owner.ok<{ id: string }>('POST', '/pages', {
          spaceId: space,
          parentId: parent?.id ?? null,
          title: 'p',
        })
        model.pages.set(page.id, {
          id: page.id,
          space,
          parent: parent?.id ?? null,
          restricted: false,
          grants: new Map(),
          deleted: false,
          deletedRoot: null,
        })
        model.order.push(page.id)
        return
      }
      case 'move': {
        const page = pick(live, op.page)
        if (!page) return
        const parent = op.parent % (live.length + 1) === live.length ? undefined : pick(live, op.parent)
        const space = parent?.space ?? spaces[op.space]!
        const reply = await owner.request('POST', `/pages/${page.id}/move`, {
          spaceId: space,
          parentId: parent?.id ?? null,
        })
        const loop = parent !== undefined && model.subtree(page.id).some((p) => p.id === parent.id)
        expect(reply.status, JSON.stringify(reply.body)).toBe(loop ? 400 : 200)
        if (loop) return
        page.parent = parent?.id ?? null
        for (const p of model.subtree(page.id)) p.space = space
        return
      }
      case 'delete': {
        const page = pick(live, op.page)
        if (!page) return
        await owner.ok('DELETE', `/pages/${page.id}`)
        const mark = (p: ModelPage) => {
          if (p.deleted) return
          p.deleted = true
          p.deletedRoot = page.id
          for (const child of model.children(p.id)) mark(child)
        }
        mark(page)
        return
      }
      case 'restore': {
        const page = pick(model.deleted(), op.page)
        if (!page) return
        await owner.ok('POST', `/pages/${page.id}/restore`)
        const root = page.deletedRoot
        const revive = (p: ModelPage) => {
          p.deleted = false
          p.deletedRoot = null
          for (const child of model.children(p.id)) if (child.deleted && child.deletedRoot === root) revive(child)
        }
        const parent = page.parent ? model.pages.get(page.parent)! : null
        const before = PEOPLE.map((name) => model.role(name, page))
        revive(page)
        if (parent?.deleted) {
          // It goes to the top of the space. Grants it had through a page above it become its own.
          const from = model.accessRoot(page)
          if (from !== page.id && from !== page.space) {
            page.restricted = true
            page.grants = new Map(model.grantsOf(from))
          }
          page.parent = null
        }
        // Where it returns to must not matter for anybody.
        expect(PEOPLE.map((name) => model.role(name, page))).toEqual(before)
        return
      }
      case 'grant': {
        const page = pick(live, op.page)
        if (!page) return
        const { list, map } = toGrants(op.grants)
        await owner.ok('PUT', `/pages/${page.id}/grants`, { grants: list })
        page.restricted = true
        page.grants = map
        return
      }
      case 'clear': {
        const page = pick(live, op.page)
        if (!page) return
        await owner.ok('DELETE', `/pages/${page.id}/grants`)
        page.restricted = false
        page.grants = new Map()
        return
      }
      case 'spaceGrant': {
        const { list, map } = toGrants(op.grants)
        await owner.ok('PUT', `/spaces/${spaces[op.space]}/grants`, { grants: list })
        model.spaceGrants.set(spaces[op.space]!, map)
        return
      }
    }
  }

  it('keeps access roots, visibility and the tree right through random changes', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { minLength: 10, maxLength: 40, size: 'max' }),
        fc.nat(3),
        async (ops, viewer) => {
          const model = new Model()
          const spaces: string[] = []
          for (let i = 0; i < 2; i++) {
            const id = await app.space({ [users.u0.id]: 'full', [users.u1.id]: 'view' }, `Random ${i}`)
            spaces.push(id)
            model.spaceGrants.set(
              id,
              new Map<SubjectKey, Role>([
                ['u0', 'full'],
                ['u1', 'view'],
              ]),
            )
          }
          for (const op of ops) {
            await apply(model, spaces, op)
            await check(model)
          }
          await checkTree(model, spaces, PEOPLE[viewer]!)
        },
      ),
      { seed: SEED, numRuns: RUNS },
    )
  }, 300_000)
})
