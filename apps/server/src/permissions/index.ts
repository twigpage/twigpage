import { type Grant, ROLES, type Role, roleAtLeast } from '@twigpage/schema/api'
import { type RawBuilder, sql } from 'kysely'
import type { Actor } from '../core/actor.ts'
import { grantsWithNames } from '../core/audit-names.ts'
import { badRequest, forbidden, notFound } from '../core/errors.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db, PageRow } from '../db/index.ts'
import { lockTree } from '../pages/lock.ts'

/**
 * The only place that decides who may do what. HTTP API, live editing, search, files, webhooks, MCP and publishing all
 * ask here.
 *
 * Every page has an `access_root`: the nearest page above it (or itself) with its own grants, otherwise its space. The
 * role on a page is the strongest role somebody has on that access root, directly, through a group or as "everyone".
 */

export interface PageAccess {
  page: PageRow
  role: Role
}

const RANK = sql.raw(`case g.role ${ROLES.map((role, rank) => `when '${role}' then ${rank}`).join(' ')} end`)

/** A token with the scope `read` never gets more than `view`. */
const capped = (actor: Actor, role: Role | null): Role | null => (role && actor.scope === 'read' ? 'view' : role)

/**
 * Grants that apply to the actor, for a query on `grants` with the alias `g`. Group membership and the account state are
 * read from the database, not from the actor: an actor can outlive a request (live editing, MCP sessions), and a
 * removed membership or a disabled account must count at once.
 */
const subjects = (actor: Actor): RawBuilder<boolean> =>
  sql<boolean>`(g.subject_kind = 'everyone'
    or (g.subject_kind = 'user' and g.subject_id = ${actor.userId}::uuid)
    or (g.subject_kind = 'group' and g.subject_id in (select gm.group_id from group_members gm where gm.user_id = ${actor.userId}::uuid)))
    and exists (select 1 from users u where u.id = ${actor.userId}::uuid and u.disabled_at is null)`

/** The grant belongs to a space that is not deleted, or to a page in such a space. Deleted spaces hide everything. */
const live = sql<boolean>`not exists (select 1 from spaces s where s.deleted_at is not null
    and s.id = coalesce((select p.space_id from pages p where p.id = g.target_id), g.target_id))`

/**
 * SQL condition: the actor has at least `role` on the page. `accessRoot` is the column with the access root.
 * Use it in every query that returns pages, so that counts and totals never reveal hidden ones.
 */
export function visible(actor: Actor, role: Role = 'view', accessRoot = 'pages.access_root'): RawBuilder<boolean> {
  if (actor.kind === 'system') return sql<boolean>`true`
  if (actor.published) {
    // Every caller passes the access root column of a page alias; its id column sits next to it.
    const idColumn = accessRoot.replace(/access_root$/, 'id')
    if (role !== 'view' || idColumn === accessRoot) return sql<boolean>`false`
    return sql<boolean>`(${sql.ref(accessRoot)} = ${actor.published.accessRoot}::uuid
      and ${sql.ref(idColumn)} = any(${[...actor.published.pageIds]}::uuid[]))`
  }
  if (actor.scope === 'read' && role !== 'view') return sql<boolean>`false`
  const roles = ROLES.slice(ROLES.indexOf(role)) as unknown as string[]
  return sql<boolean>`${sql.ref(accessRoot)} in (select g.target_id from grants g
    where g.role = any(${roles}::text[]) and ${subjects(actor)} and ${live})`
}

/** Role on a space or on a page that is its own access root. */
export async function roleOnTarget(db: Db, actor: Actor, targetId: string): Promise<Role | null> {
  if (actor.kind === 'system') return 'full'
  if (actor.published) return targetId === actor.published.accessRoot ? 'view' : null
  const { rows } = await sql<{ role: Role }>`
    select g.role from grants g where g.target_id = ${targetId}::uuid and ${subjects(actor)} and ${live}
    order by ${RANK} desc limit 1`.execute(db)
  return capped(actor, rows[0]?.role ?? null)
}

/** Roles on many access roots at once, for lists and trees. */
export async function rolesOnTargets(db: Db, actor: Actor, targetIds: readonly string[]): Promise<Map<string, Role>> {
  const ids = [...new Set(targetIds)]
  if (actor.kind === 'system') return new Map(ids.map((id) => [id, 'full']))
  if (actor.published) {
    const root = actor.published.accessRoot
    return new Map(ids.includes(root) ? [[root, 'view']] : [])
  }
  if (ids.length === 0) return new Map()
  const { rows } = await sql<{ target_id: string; role: Role }>`
    select distinct on (g.target_id) g.target_id, g.role from grants g
    where g.target_id = any(${ids}::uuid[]) and ${subjects(actor)} and ${live} order by g.target_id, ${RANK} desc`.execute(
    db,
  )
  return new Map(rows.map((row) => [row.target_id, capped(actor, row.role)!]))
}

export interface AccessOptions {
  /** Also accept pages in the trash. */
  allowDeleted?: boolean
  /** Locks the page row until the end of the transaction. */
  lock?: boolean
}

/** Role on a page, or null if the page does not exist, is in the trash or may not be seen. */
export async function pageAccess(
  db: Db,
  actor: Actor,
  pageId: string,
  options: AccessOptions = {},
): Promise<PageAccess | null> {
  let query = db.selectFrom('pages').selectAll().where('id', '=', pageId)
  if (options.lock) query = query.forUpdate()
  const page = await query.executeTakeFirst()
  if (!page || (page.deleted_at && !options.allowDeleted)) return null
  // The reader of a published site shares the access root with pages that are not published (templates, pages
  // outside the site): only the listed pages count.
  if (actor.published && !actor.published.pageIds.has(page.id)) return null
  const role = await roleOnTarget(db, actor, page.access_root)
  return role ? { page, role } : null
}

/** Like `pageAccess`, but throws: `not_found` if the page may not be seen, `forbidden` if the role is too weak. */
export async function requirePage(
  db: Db,
  actor: Actor,
  pageId: string,
  role: Role,
  options: AccessOptions = {},
): Promise<PageAccess> {
  const access = await pageAccess(db, actor, pageId, options)
  if (!access) throw notFound()
  if (!roleAtLeast(access.role, role)) throw forbidden()
  return access
}

export async function requireSpace(db: Db, actor: Actor, spaceId: string, role: Role): Promise<Role> {
  const space = await db
    .selectFrom('spaces')
    .select('id')
    .where('id', '=', spaceId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  const actual = space ? await roleOnTarget(db, actor, spaceId) : null
  if (!actual) throw notFound('Space')
  if (!roleAtLeast(actual, role)) throw forbidden()
  return actual
}

/**
 * The anonymous reader of a published site. It sees the published pages and nothing else: lists, database views,
 * relations and rollups computed for it contain only those pages. A filter for "me" matches nobody.
 */
export function publishedReader(accessRoot: string, pageIds: ReadonlySet<string>): Actor {
  return {
    kind: 'user',
    userId: null,
    name: 'Reader',
    isAdmin: false,
    groupIds: [],
    agent: false,
    scope: 'read',
    sessionId: null,
    tokenId: null,
    published: { accessRoot, pageIds },
  }
}

/** Administration of users, groups and settings. Says nothing about the right to read pages. */
export function requireAdmin(actor: Actor): void {
  if (!actor.isAdmin || actor.scope === 'read') throw forbidden('Only administrators can do this.')
}

/** For changes that need no role on a page, such as favorites: a token with the scope `read` changes nothing. */
export function requireWrite(actor: Actor): void {
  if (actor.scope === 'read') throw forbidden('This access token may only read.')
}

/**
 * Ids of the ancestors the actor sees, outermost first. Stops at the first hidden one: the tree shows a page whose parent is
 * hidden at the top level, so ancestors above a hidden one lead nowhere.
 */
export async function visibleAncestors(db: Db, actor: Actor, pageId: string): Promise<string[]> {
  const { rows } = await sql<{ id: string; seen: boolean }>`
    with recursive up as (
      select p.id, p.parent_id, p.access_root, 1 as depth from pages p
        where p.id = (select parent_id from pages where id = ${pageId}::uuid)
      union
      select p.id, p.parent_id, p.access_root, up.depth + 1 from pages p join up on p.id = up.parent_id
        where up.depth < 1000
    ) select up.id, ${visible(actor, 'view', 'up.access_root')} as seen from up order by up.depth`.execute(db)
  const chain: string[] = []
  for (const row of rows) {
    if (!row.seen) break
    chain.unshift(row.id)
  }
  return chain
}

/**
 * The page and every page below it, in any depth, as far as `condition` allows: where a page does not meet it, the way
 * down ends. Rows of databases count as well.
 *
 * One statement for each level instead of a recursive one. After thousands of pages were added or deleted, PostgreSQL
 * plans with old numbers, and reads the whole table for each single page of a recursive statement.
 */
export async function subtreeIds(db: Db, pageId: string, condition = sql<boolean>`true`): Promise<string[]> {
  const ids = new Set([pageId])
  for (let level = [pageId]; level.length > 0; ) {
    const { rows } = await sql<{ id: string }>`
      select id from pages where parent_id = any(${level}::uuid[]) and ${condition}`.execute(db)
    level = rows.map((row) => row.id).filter((id) => !ids.has(id))
    for (const id of level) ids.add(id)
  }
  return [...ids]
}

/**
 * Sets `access_root` for a page and everything below it that inherits from it. Call this after a move and after a change
 * of `restricted`, in the same transaction.
 */
export async function refreshAccessRoots(db: Db, pageId: string): Promise<void> {
  const ids = await subtreeIds(db, pageId, sql`not restricted`)
  await sql`
    update pages set access_root = page.root from (
      select case when page.restricted then page.id else coalesce(parent.access_root, page.space_id) end as root
      from pages page left join pages parent on parent.id = page.parent_id where page.id = ${pageId}::uuid
    ) page where pages.id = any(${ids}::uuid[]) and pages.access_root <> page.root`.execute(db)
}

async function writeGrants(tx: Tx, targetId: string, grants: readonly Grant[]): Promise<void> {
  if (!grants.some((grant) => grant.role === 'full'))
    throw badRequest('At least one person or group needs full access.')
  const keys = grants.map((g) => `${g.subject.kind}:${g.subject.kind === 'everyone' ? '' : g.subject.id}`)
  if (new Set(keys).size !== keys.length) throw badRequest('Every person and group can be listed only once.')
  for (const [kind, table] of [
    ['user', 'users'],
    ['group', 'groups'],
  ] as const) {
    const ids = grants.flatMap((g) => (g.subject.kind === kind ? [g.subject.id] : []))
    if (ids.length === 0) continue
    const found = await tx.db.selectFrom(table).select('id').where('id', 'in', ids).execute()
    if (found.length !== ids.length) throw badRequest(`Unknown ${kind}.`)
  }
  await tx.db.deleteFrom('grants').where('target_id', '=', targetId).execute()
  await tx.db
    .insertInto('grants')
    .values(
      grants.map((grant) => ({
        target_id: targetId,
        subject_kind: grant.subject.kind,
        subject_id: grant.subject.kind === 'everyone' ? null : grant.subject.id,
        role: grant.role,
        created_by: tx.actor.userId,
      })),
    )
    .execute()
}

/** Replaces the grants of a space. The caller has checked the permission. */
export async function setSpaceGrants(tx: Tx, spaceId: string, grants: readonly Grant[]): Promise<void> {
  // Without a lock the lists of two people who save at the same time would be mixed.
  await lockTree(tx.db)
  await writeGrants(tx, spaceId, grants)
  await tx.audit(
    'space.access_changed',
    { kind: 'space', id: spaceId },
    { grants: await grantsWithNames(tx.db, grants) },
  )
  await tx.emit('access.changed', { targetIds: [spaceId], userIds: null })
}

/** Gives a page its own grants, which replace the inherited ones for it and everything below. */
export async function setPageGrants(tx: Tx, pageId: string, grants: readonly Grant[]): Promise<void> {
  // Access roots below the page change: a simultaneous move must not work with the old ones.
  await lockTree(tx.db)
  const page = await tx.db
    .selectFrom('pages')
    .select(['access_root', 'restricted'])
    .where('id', '=', pageId)
    .forUpdate()
    .executeTakeFirstOrThrow()
  await writeGrants(tx, pageId, grants)
  if (!page.restricted) {
    await tx.db.updateTable('pages').set({ restricted: true }).where('id', '=', pageId).execute()
    await refreshAccessRoots(tx.db, pageId)
  }
  await tx.audit('page.access_changed', { kind: 'page', id: pageId }, { grants: await grantsWithNames(tx.db, grants) })
  await tx.emit('access.changed', { targetIds: [pageId, page.access_root], userIds: null })
}

/** Removes the page's own grants, so that it inherits again. */
export async function clearPageGrants(tx: Tx, pageId: string): Promise<void> {
  await lockTree(tx.db)
  const page = await tx.db
    .selectFrom('pages')
    .select('restricted')
    .where('id', '=', pageId)
    .forUpdate()
    .executeTakeFirstOrThrow()
  if (!page.restricted) return
  await tx.db.updateTable('pages').set({ restricted: false }).where('id', '=', pageId).execute()
  await refreshAccessRoots(tx.db, pageId)
  await tx.db.deleteFrom('grants').where('target_id', '=', pageId).execute()
  const { access_root } = await tx.db
    .selectFrom('pages')
    .select('access_root')
    .where('id', '=', pageId)
    .executeTakeFirstOrThrow()
  await tx.audit('page.access_inherited', { kind: 'page', id: pageId })
  await tx.emit('access.changed', { targetIds: [pageId, access_root], userIds: null })
}

/**
 * A page that loses its place below the page it has its access from keeps this access: the grants become its own. Does
 * nothing for a page with its own grants, or one that has its access from the space. The caller holds the lock of the
 * tree and has checked the permission.
 */
export async function inheritedGrantsBecomeOwn(tx: Tx, pageId: string): Promise<void> {
  const page = await tx.db
    .selectFrom('pages')
    .select(['access_root', 'space_id'])
    .where('id', '=', pageId)
    .executeTakeFirstOrThrow()
  if (page.access_root === pageId || page.access_root === page.space_id) return
  await takeGrantsOf(tx, pageId, page.access_root)
}

/**
 * Gives a page the same grants as a space or another page has, as its own. The caller holds the lock of the tree and has
 * checked the permission.
 */
export async function takeGrantsOf(tx: Tx, pageId: string, from: string): Promise<void> {
  await tx.db.deleteFrom('grants').where('target_id', '=', pageId).execute()
  const { rows: grants } = await sql<{ subject_kind: string; subject_id: string | null; role: Role }>`
    insert into grants (target_id, subject_kind, subject_id, role, created_by)
    select ${pageId}::uuid, subject_kind, subject_id, role, ${tx.actor.userId}::uuid from grants
    where target_id = ${from}::uuid returning subject_kind, subject_id, role`.execute(tx.db)
  await tx.db.updateTable('pages').set({ restricted: true }).where('id', '=', pageId).execute()
  await refreshAccessRoots(tx.db, pageId)
  await tx.audit(
    'page.access_changed',
    { kind: 'page', id: pageId },
    {
      grants: await grantsWithNames(
        tx.db,
        grants.map(({ subject_kind, subject_id, role }) => ({
          subject: subject_id ? { kind: subject_kind, id: subject_id } : { kind: subject_kind },
          role,
        })),
      ),
    },
  )
  await tx.emit('access.changed', { targetIds: [pageId, from], userIds: null })
}

/** Everybody who administers the application now, for notifications about things that belong to no page. */
export async function activeAdmins(db: Db): Promise<string[]> {
  const rows = await db
    .selectFrom('users')
    .select('id')
    .where('kind', '=', 'person')
    .where('is_admin', '=', true)
    .where('disabled_at', 'is', null)
    .execute()
  return rows.map((row) => row.id)
}

/** All active people who may see a page, for notifications and live events. */
export async function usersWithAccess(db: Db, accessRoot: string, userIds: readonly string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set()
  const { rows } = await sql<{ id: string }>`
    select id from users where id = any(${userIds as string[]}::uuid[]) and disabled_at is null and exists (
      select 1 from grants g where g.target_id = ${accessRoot}::uuid and ${live} and (
        g.subject_kind = 'everyone' or (g.subject_kind = 'user' and g.subject_id = users.id)
        or (g.subject_kind = 'group' and g.subject_id in (select group_id from group_members where user_id = users.id))))`.execute(
    db,
  )
  return new Set(rows.map((row) => row.id))
}
