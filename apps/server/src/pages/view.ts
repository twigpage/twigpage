import type { Page, RelatedPage, TreeNode, Verification } from '@twigpage/schema/api'
import { type RawBuilder, sql } from 'kysely'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import type { Db, PageRow } from '../db/index.ts'
import { type PageAccess, rolesOnTargets, visible, visibleAncestors } from '../permissions/index.ts'

/** Pages that the tree shows: no rows of databases, no templates, nothing in the trash. */
export { visibleAncestors }

export const IN_TREE = (alias: string): RawBuilder<boolean> =>
  sql<boolean>`${sql.ref(`${alias}.deleted_at`)} is null and ${sql.ref(`${alias}.database_id`)} is null
    and not ${sql.ref(`${alias}.is_template`)}`

export interface NodeRow {
  id: string
  space_id: string
  parent_id: string | null
  kind: 'page' | 'database'
  title: string
  icon: string | null
  restricted: boolean
  access_root: string
  has_children: boolean
  parent_visible: boolean
}

/**
 * Columns of a tree node for the page `p`. `has_children` counts only children the actor sees. `parent_visible` is
 * false when the parent is hidden; such a page is shown at the top level and its parent id is not given out.
 */
export const nodeColumns = (actor: Actor): RawBuilder<unknown> => sql`p.id, p.space_id, p.parent_id, p.kind, p.title,
  p.icon, p.restricted, p.access_root,
  exists (select 1 from pages c where c.parent_id = p.id and ${IN_TREE('c')}
    and ${visible(actor, 'view', 'c.access_root')}) as has_children,
  (p.parent_id is not null and exists (select 1 from pages par where par.id = p.parent_id
    and ${visible(actor, 'view', 'par.access_root')})) as parent_visible`

export async function toTreeNodes(db: Db, actor: Actor, rows: readonly NodeRow[]): Promise<TreeNode[]> {
  const roles = await rolesOnTargets(
    db,
    actor,
    rows.map((row) => row.access_root),
  )
  return rows.flatMap((row) => {
    const role = roles.get(row.access_root)
    if (!role) return []
    return [
      {
        id: row.id,
        spaceId: row.space_id,
        parentId: row.parent_visible ? row.parent_id : null,
        kind: row.kind,
        title: row.title,
        icon: row.icon,
        hasChildren: row.has_children,
        role,
        restricted: row.restricted,
      },
    ]
  })
}

/** Tree nodes for the given pages, in the given order. Pages the actor may not see are left out. */
export async function nodesFor(db: Db, actor: Actor, pageIds: readonly string[]): Promise<TreeNode[]> {
  if (pageIds.length === 0) return []
  const { rows } = await sql<NodeRow>`select ${nodeColumns(actor)} from pages p
    where p.id = any(${pageIds as string[]}::uuid[]) and p.deleted_at is null
      and ${visible(actor, 'view', 'p.access_root')}`.execute(db)
  const byId = new Map(rows.map((row) => [row.id, row]))
  return toTreeNodes(
    db,
    actor,
    pageIds.flatMap((id) => byId.get(id) ?? []),
  )
}

export async function relatedPages(db: Db, ids: readonly string[]): Promise<RelatedPage[]> {
  if (ids.length === 0) return []
  const rows = await db
    .selectFrom('pages')
    .select(['id', 'title', 'icon'])
    .where('id', 'in', [...ids])
    .execute()
  const byId = new Map(rows.map((row) => [row.id, row]))
  return ids.flatMap((id) => byId.get(id) ?? [])
}

export async function verificationOf(db: Db, pageId: string): Promise<Verification | null> {
  const row = await db.selectFrom('verifications').selectAll().where('page_id', '=', pageId).executeTakeFirst()
  if (!row) return null
  const ids = [row.owner_id, row.verified_by].filter((id): id is string => id !== null)
  const users = ids.length
    ? await db.selectFrom('users').select(['id', 'name', 'kind', 'avatar_url']).where('id', 'in', ids).execute()
    : []
  const ref = (id: string | null) => {
    const user = users.find((u) => u.id === id)
    return user ? { id: user.id, name: user.name, kind: user.kind, avatarUrl: user.avatar_url } : null
  }
  const now = Date.now()
  const state = !row.verified_at
    ? 'unverified'
    : row.expires_at && row.expires_at.getTime() <= now
      ? 'expired'
      : 'verified'
  return {
    owner: ref(row.owner_id),
    verifiedAt: row.verified_at?.toISOString() ?? null,
    verifiedBy: ref(row.verified_by),
    expiresAt: row.expires_at?.toISOString() ?? null,
    state,
  }
}

/** Property values of a row. Values of another database (after a move) stay stored but are not shown. */
async function propertiesOf(ctx: AppContext, page: PageRow): Promise<Page['properties']> {
  if (!page.database_id) return {}
  const known = new Set(
    (await ctx.databases.properties(page.database_id)).filter((p) => !p.deleted_at).map((p) => p.id),
  )
  return Object.fromEntries(Object.entries(page.properties).filter(([id]) => known.has(id))) as Page['properties']
}

/** The complete page as the API returns it. */
export async function pageView(ctx: AppContext, db: Db, actor: Actor, access: PageAccess): Promise<Page> {
  const { page, role } = access
  const ancestors = await visibleAncestors(db, actor, page.id)
  const [created, updated] = await ctx.users.authors([
    { userId: page.created_by, agent: page.created_by_agent },
    { userId: page.updated_by, agent: page.updated_by_agent },
  ])
  const personal = actor.userId
    ? await sql<{ favorite: boolean; watching: boolean }>`select
        exists (select 1 from favorites where user_id = ${actor.userId}::uuid and page_id = ${page.id}::uuid) as favorite,
        exists (select 1 from watches where user_id = ${actor.userId}::uuid and page_id = ${page.id}::uuid) as watching`
        .execute(db)
        .then((r) => r.rows[0]!)
    : { favorite: false, watching: false }
  const threads = await db
    .selectFrom('comment_threads')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('page_id', '=', page.id)
    .where('resolved_at', 'is', null)
    .executeTakeFirstOrThrow()
  const parentVisible = page.parent_id !== null && ancestors.at(-1) === page.parent_id
  return {
    id: page.id,
    spaceId: page.space_id,
    parentId: parentVisible ? page.parent_id : null,
    databaseId: page.database_id,
    kind: page.kind,
    title: page.title,
    icon: page.icon,
    cover: page.cover,
    fullWidth: page.full_width,
    linkOnly: page.link_only,
    restricted: page.restricted,
    role,
    breadcrumbs: await relatedPages(db, ancestors),
    properties: await propertiesOf(ctx, page),
    createdAt: page.created_at.toISOString(),
    createdBy: created!,
    updatedAt: page.updated_at.toISOString(),
    updatedBy: updated!,
    deletedAt: page.deleted_at?.toISOString() ?? null,
    verification: await verificationOf(db, page.id),
    favorite: personal.favorite,
    watching: personal.watching,
    openThreads: Number(threads.n),
  }
}
