import { type Grant, type Role, roleAtLeast } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Reply, TestApp, TestUser } from '../harness.ts'

/**
 * One table of permission cases for every entry point (HTTP API, search, live editing, files, MCP, publishing).
 *
 * `buildWorld` creates people, groups, spaces and pages through the HTTP API, including moves, deletions and grant
 * changes. `CASES` says for every person and page which role must come out. An entry point implements
 * `PermissionAdapter` and calls `describePermissionCases`; everything else is shared.
 */

/** The people of the world. */
export const WHO = [
  'owner',
  'editor',
  'commenter',
  'viewer',
  /** Member of the group that has `edit` on space A. */
  'member',
  /** Has no grant of their own; gets only what "everyone" gets. */
  'outsider',
  /** Administrator without any grant. */
  'admin',
  /** Had `edit` on space A, then the account was disabled. */
  'disabled',
  /** A token with the scope `read` of `editor`. */
  'readToken',
] as const
export type Who = (typeof WHO)[number]

/** Pages of the world. The comment says how each one gets its permissions. */
export const PAGES = [
  /** Space A, inherits from the space. */
  'a.inherited',
  /** Below `a.inherited`. */
  'a.nested',
  /** Own grants: owner full, viewer edit, group view. */
  'a.own',
  /** Below `a.own`, inherits from it. */
  'a.ownChild',
  /** Below `a.ownChild`, own grants again: owner full, outsider view. */
  'a.ownNested',
  /** Below `a.ownNested`. */
  'a.ownNestedChild',
  /** Own grants: owner full, everyone comment. */
  'a.everyone',
  /** Own grants: owner full, group comment. */
  'a.groupOnly',
  /** Created below `a.own`, then moved to the top level of A: inherits from the space. */
  'a.movedOut',
  /** Created at the top level of A, then moved below `a.own`. */
  'a.movedIn',
  /** Below `a.movedIn`, came along. */
  'a.movedInChild',
  /** Had own grants (owner only), which were removed again. */
  'a.cleared',
  /** In the trash. */
  'a.trashed',
  /** Went into the trash with `a.trashed`. */
  'a.trashedChild',
  /** Deleted and restored. */
  'a.restored',
  /** Own grants (owner full, viewer view), moved to space B, where everyone may view: keeps its own grants. */
  'a.toB',
  /** Moved from A to the top level of B: now inherits from B. */
  'a.toBInherit',
  /** Space B (everyone view, owner full). */
  'b.inherited',
  /** Own grants in B: owner full, group view. */
  'b.own',
  /** Space C (owner full only). */
  'c.top',
  'c.mid',
  /** Below `c.mid`, own grants: owner full, outsider view, viewer edit. The only page outsider sees in C. */
  'c.deep',
  /** Space D gave everyone view, then the space was deleted. */
  'd.page',
] as const
export type PageKey = (typeof PAGES)[number]

type Roles = Partial<Record<Who, Role>>
const SPACE_A: Roles = {
  owner: 'full',
  editor: 'edit',
  commenter: 'comment',
  viewer: 'view',
  member: 'edit',
  readToken: 'view',
}
const SPACE_B: Roles = {
  owner: 'full',
  editor: 'view',
  commenter: 'view',
  viewer: 'view',
  member: 'view',
  outsider: 'view',
  admin: 'view',
  readToken: 'view',
}
const OWN_A: Roles = { owner: 'full', viewer: 'edit', member: 'view' }
const NESTED: Roles = { owner: 'full', outsider: 'view' }

/** Expected role of every person on every page. Missing = no access. */
export const EXPECTED: Record<PageKey, Roles> = {
  'a.inherited': SPACE_A,
  'a.nested': SPACE_A,
  'a.own': OWN_A,
  'a.ownChild': OWN_A,
  'a.ownNested': NESTED,
  'a.ownNestedChild': NESTED,
  'a.everyone': {
    owner: 'full',
    editor: 'comment',
    commenter: 'comment',
    viewer: 'comment',
    member: 'comment',
    outsider: 'comment',
    admin: 'comment',
    readToken: 'view',
  },
  'a.groupOnly': { owner: 'full', member: 'comment' },
  'a.movedOut': SPACE_A,
  'a.movedIn': OWN_A,
  'a.movedInChild': OWN_A,
  'a.cleared': SPACE_A,
  'a.trashed': SPACE_A,
  'a.trashedChild': SPACE_A,
  'a.restored': SPACE_A,
  'a.toB': { owner: 'full', viewer: 'view' },
  'a.toBInherit': SPACE_B,
  'b.inherited': SPACE_B,
  'b.own': { owner: 'full', member: 'view' },
  'c.top': { owner: 'full' },
  'c.mid': { owner: 'full' },
  'c.deep': { owner: 'full', outsider: 'view', viewer: 'edit' },
  'd.page': {},
}
export const TRASHED: ReadonlySet<PageKey> = new Set(['a.trashed', 'a.trashedChild'])

export interface PermissionCase {
  who: Who
  page: PageKey
  /** Role on the page; null = the page must look as if it did not exist. */
  role: Role | null
  /** The page is in the trash: nobody may open it as a live page, but it shows in the trash of those with a role. */
  trashed: boolean
  canRead: boolean
  canEdit: boolean
  canComment: boolean
}

export const CASES: readonly PermissionCase[] = WHO.flatMap((who) =>
  PAGES.map((page) => {
    const role = EXPECTED[page][who] ?? null
    const trashed = TRASHED.has(page)
    return {
      who,
      page,
      role,
      trashed,
      canRead: role !== null && !trashed,
      canEdit: roleAtLeast(role, 'edit') && !trashed,
      canComment: roleAtLeast(role, 'comment') && !trashed,
    }
  }),
)

/** Pages `who` must find in a list of live pages (tree, search, …). */
export const visibleTo = (who: Who): PageKey[] => CASES.filter((c) => c.who === who && c.canRead).map((c) => c.page)

/** Somebody who sends requests: a person with a session, or a token. */
export interface Subject {
  who: Who
  user: TestUser
  /** The bearer token, for subjects that are a token rather than a session. */
  token?: string
  request<T = unknown>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<Reply<T>>
}

export interface World {
  app: TestApp
  subjects: Record<Who, Subject>
  pages: Record<PageKey, string>
  spaces: { a: string; b: string; c: string; d: string }
  groupId: string
  /** A page in space B, which everybody but `disabled` may see; every page of the world links to it. */
  hub: string
  /** A word that appears in the text of every page of the world, for list checks through search. */
  marker: string
  /** A word that appears only in the text of this page. */
  word(page: PageKey): string
  keyOf(pageId: string): PageKey | undefined
}

/** What an entry point has to answer. Leave out what the entry point cannot do. */
export interface PermissionAdapter {
  canRead(subject: Subject, pageId: string, world: World): Promise<boolean>
  canEdit?(subject: Subject, pageId: string, world: World): Promise<boolean>
  canComment?(subject: Subject, pageId: string, world: World): Promise<boolean>
  /** Ids of all live pages the subject finds; ids outside the world are ignored. */
  listVisible?(subject: Subject, world: World): Promise<Iterable<string>>
  /** Ids of the pages the subject finds in the trash. */
  listTrash?(subject: Subject, world: World): Promise<Iterable<string>>
}

function tokenSubject(app: TestApp, who: Who, user: TestUser, token: string): Subject {
  return {
    who,
    user,
    token,
    async request(method, path, body) {
      const response = await app.http.inject({
        method,
        url: `/api/v1${path}`,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      })
      const json = response.headers['content-type']?.toString().includes('json')
      return { status: response.statusCode, body: (json ? response.json() : response.body) as never }
    },
  }
}

const userGrant = (user: TestUser, role: Role): Grant => ({ subject: { kind: 'user', id: user.id }, role })

/**
 * Builds the world through the HTTP API of `app`. The application must have working `docs` and `databases` services
 * (real or fake), because pages are created with content.
 */
export async function buildWorld(app: TestApp): Promise<World> {
  const groupId = await app.group('Team')
  const owner = await app.user('Owner')
  const editor = await app.user('Editor')
  const commenter = await app.user('Commenter')
  const viewer = await app.user('Viewer')
  const member = await app.user('Member', { groups: [groupId] })
  const outsider = await app.user('Outsider')
  const admin = await app.user('Admin', { admin: true })
  const disabled = await app.user('Disabled')
  const group = (role: Role): Grant => ({ subject: { kind: 'group', id: groupId }, role })
  const everyone = (role: Role): Grant => ({ subject: { kind: 'everyone' }, role })

  const a = await app.space(
    [
      userGrant(owner, 'full'),
      userGrant(editor, 'edit'),
      userGrant(commenter, 'comment'),
      userGrant(viewer, 'view'),
      userGrant(disabled, 'edit'),
      group('edit'),
    ],
    'Space A',
  )
  const b = await app.space([userGrant(owner, 'full'), everyone('view')], 'Space B')
  const c = await app.space([userGrant(owner, 'full')], 'Space C')
  const d = await app.space([userGrant(owner, 'full'), everyone('view')], 'Space D')

  const marker = 'permissionmarker'
  const words = new Map<PageKey, string>()
  // Letters only, and no word contains another, so that search finds exactly the right page.
  const word = (key: PageKey) => words.get(key)!
  PAGES.forEach((key, i) => {
    words.set(key, `pw${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}x`)
  })

  const hub = (await owner.ok<{ id: string }>('POST', '/pages', { spaceId: b, parentId: null, title: 'Hub' })).id
  const pages = {} as Record<PageKey, string>
  const create = async (key: PageKey, space: string, parent: PageKey | null) => {
    const page = await owner.ok<{ id: string }>('POST', '/pages', {
      spaceId: space,
      parentId: parent ? pages[parent] : null,
      title: `Page ${key}`,
      markdown: `${marker} ${word(key)} [hub](/p/${hub})`,
    })
    pages[key] = page.id
  }
  const restrict = (key: PageKey, grants: Grant[]) => owner.ok('PUT', `/pages/${pages[key]}/grants`, { grants })
  const move = (key: PageKey, spaceId: string, parent: PageKey | null) =>
    owner.ok('POST', `/pages/${pages[key]}/move`, { spaceId, parentId: parent ? pages[parent] : null })

  await create('a.inherited', a, null)
  await create('a.nested', a, 'a.inherited')
  await create('a.own', a, null)
  await restrict('a.own', [userGrant(owner, 'full'), userGrant(viewer, 'edit'), group('view')])
  await create('a.ownChild', a, 'a.own')
  await create('a.ownNested', a, 'a.ownChild')
  await restrict('a.ownNested', [userGrant(owner, 'full'), userGrant(outsider, 'view')])
  await create('a.ownNestedChild', a, 'a.ownNested')
  await create('a.everyone', a, null)
  await restrict('a.everyone', [userGrant(owner, 'full'), everyone('comment')])
  await create('a.groupOnly', a, null)
  await restrict('a.groupOnly', [userGrant(owner, 'full'), group('comment')])
  await create('a.movedOut', a, 'a.own')
  await move('a.movedOut', a, null)
  await create('a.movedIn', a, null)
  await create('a.movedInChild', a, 'a.movedIn')
  await move('a.movedIn', a, 'a.ownChild')
  await create('a.cleared', a, null)
  await restrict('a.cleared', [userGrant(owner, 'full')])
  await owner.ok('DELETE', `/pages/${pages['a.cleared']}/grants`)
  await create('a.trashed', a, null)
  await create('a.trashedChild', a, 'a.trashed')
  await owner.ok('DELETE', `/pages/${pages['a.trashed']}`)
  await create('a.restored', a, null)
  await owner.ok('DELETE', `/pages/${pages['a.restored']}`)
  await owner.ok('POST', `/pages/${pages['a.restored']}/restore`)
  await create('a.toB', a, null)
  await restrict('a.toB', [userGrant(owner, 'full'), userGrant(viewer, 'view')])
  await move('a.toB', b, null)
  await create('a.toBInherit', a, null)
  await move('a.toBInherit', b, null)
  await create('b.inherited', b, null)
  await create('b.own', b, null)
  await restrict('b.own', [userGrant(owner, 'full'), group('view')])
  await create('c.top', c, null)
  await create('c.mid', c, 'c.top')
  await create('c.deep', c, 'c.mid')
  await restrict('c.deep', [userGrant(owner, 'full'), userGrant(outsider, 'view'), userGrant(viewer, 'edit')])
  await create('d.page', d, null)
  await owner.ok('DELETE', `/spaces/${d}?confirm=Space%20D`)

  await app.ctx.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', disabled.id).execute()
  await app.ctx.docs.flush()
  await app.settle()

  const session = (who: Who, user: TestUser): Subject => ({ who, user, request: user.request })
  const byId = new Map(Object.entries(pages).map(([key, id]) => [id, key as PageKey]))
  return {
    app,
    subjects: {
      owner: session('owner', owner),
      editor: session('editor', editor),
      commenter: session('commenter', commenter),
      viewer: session('viewer', viewer),
      member: session('member', member),
      outsider: session('outsider', outsider),
      admin: session('admin', admin),
      disabled: session('disabled', disabled),
      readToken: tokenSubject(app, 'readToken', editor, await editor.token('read')),
    },
    pages,
    spaces: { a, b, c, d },
    groupId,
    hub,
    marker,
    word,
    keyOf: (id) => byId.get(id),
  }
}

/**
 * Runs the whole table against one entry point. `setup` runs once before the tests and returns the world, usually from
 * `buildWorld`. `skip` leaves out cases the entry point cannot answer (say why in the caller).
 */
export function describePermissionCases(
  name: string,
  adapter: PermissionAdapter,
  setup: () => Promise<World>,
  options: { close?: () => Promise<void>; skip?: (c: PermissionCase) => boolean } = {},
): void {
  describe(`permission cases: ${name}`, () => {
    let world: World
    beforeAll(async () => {
      world = await setup()
    }, 120_000)
    afterAll(async () => {
      await options.close?.()
    })

    for (const who of WHO) {
      describe(who, () => {
        for (const c of CASES.filter((x) => x.who === who && !options.skip?.(x))) {
          it(`${c.page}: ${c.trashed ? 'trashed, ' : ''}${c.role ?? 'no access'}`, async () => {
            const subject = world.subjects[who]
            const id = world.pages[c.page]
            expect(await adapter.canRead(subject, id, world), 'read').toBe(c.canRead)
            if (adapter.canEdit) expect(await adapter.canEdit(subject, id, world), 'edit').toBe(c.canEdit)
            if (adapter.canComment) expect(await adapter.canComment(subject, id, world), 'comment').toBe(c.canComment)
          })
        }
        const { listVisible, listTrash } = adapter
        if (listVisible)
          it('lists exactly the visible pages', async () => {
            const found = [...(await listVisible(world.subjects[who], world))].flatMap((id) => world.keyOf(id) ?? [])
            expect(found.sort()).toEqual(visibleTo(who).sort())
          })
        if (listTrash)
          it('lists exactly the visible pages in the trash', async () => {
            const found = [...(await listTrash(world.subjects[who], world))].flatMap((id) => world.keyOf(id) ?? [])
            // Only the deleted page itself is listed, not the pages that went with it.
            const expected = CASES.some((x) => x.who === who && x.page === 'a.trashed' && x.role !== null)
            expect(found).toEqual(expected ? ['a.trashed'] : [])
          })
      })
    }
  })
}
