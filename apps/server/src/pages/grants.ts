import { AccessInfo, type Grant, type GrantWithName, Id, roleAtLeast, SaveGrants } from '@twigpage/schema/api'
import { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import { notFound } from '../core/errors.ts'
import { lockTree } from '../core/locks.ts'
import type { Routes } from '../core/routes.ts'
import { stale } from '../core/stale.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import {
  clearPageGrants,
  pageAccess,
  requireAdmin,
  requirePage,
  requireSpace,
  roleOnTarget,
  setPageGrants,
  setSpaceGrants,
} from '../permissions/index.ts'

const Params = z.object({ id: Id })

async function grantsWithNames(db: Db, targetId: string): Promise<GrantWithName[]> {
  const rows = await db
    .selectFrom('grants')
    .leftJoin('users', (join) =>
      join.onRef('users.id', '=', 'grants.subject_id').on('grants.subject_kind', '=', 'user'),
    )
    .leftJoin('groups', (join) =>
      join.onRef('groups.id', '=', 'grants.subject_id').on('grants.subject_kind', '=', 'group'),
    )
    .select([
      'grants.subject_kind',
      'grants.subject_id',
      'grants.role',
      'users.name as user_name',
      'groups.name as group_name',
    ])
    .where('grants.target_id', '=', targetId)
    .orderBy('grants.created_at')
    .execute()
  return rows.map((row) => ({
    subject:
      row.subject_kind === 'everyone' ? { kind: 'everyone' as const } : { kind: row.subject_kind, id: row.subject_id! },
    role: row.role,
    name: row.subject_kind === 'everyone' ? 'Everyone' : (row.user_name ?? row.group_name ?? ''),
  }))
}

export async function spaceAccessInfo(db: Db, spaceId: string): Promise<AccessInfo> {
  const space = await db.selectFrom('spaces').select('name').where('id', '=', spaceId).executeTakeFirstOrThrow()
  return { source: { kind: 'space', id: spaceId, title: space.name }, grants: await grantsWithNames(db, spaceId) }
}

/**
 * Where a page gets its access from. The title of the source page is left out for somebody who may not see that page:
 * an administrator manages grants without reading restricted pages, until granting himself access.
 */
export async function pageAccessInfo(db: Db, actor: Actor, pageId: string): Promise<AccessInfo> {
  const page = await db
    .selectFrom('pages')
    .select(['id', 'title', 'restricted', 'access_root', 'space_id'])
    .where('id', '=', pageId)
    .executeTakeFirstOrThrow()
  if (page.access_root === page.space_id) return spaceAccessInfo(db, page.space_id)
  const root = await db.selectFrom('pages').select('title').where('id', '=', page.access_root).executeTakeFirstOrThrow()
  const readable = (await pageAccess(db, actor, page.access_root)) !== null
  return {
    source: { kind: page.restricted ? 'self' : 'page', id: page.access_root, title: readable ? root.title : null },
    grants: await grantsWithNames(db, page.access_root),
  }
}

/**
 * Full access, or an administrator. Administrators may give themselves access to anything (the plan wants that), and
 * the audit log records it separately. The caller holds the tree lock: otherwise somebody whose right is being
 * withdrawn could give it back to himself with a request that waits meanwhile.
 */
async function requireGrantRight(tx: Tx, targetId: string, kind: 'space' | 'page'): Promise<void> {
  const role =
    kind === 'space'
      ? await roleOnTarget(tx.db, tx.actor, targetId)
      : ((await pageAccess(tx.db, tx.actor, targetId))?.role ?? null)
  if (roleAtLeast(role, 'full')) return
  if (!tx.actor.isAdmin) {
    if (kind === 'space') await requireSpace(tx.db, tx.actor, targetId, 'full')
    else await requirePage(tx.db, tx.actor, targetId, 'full')
    return
  }
  requireAdmin(tx.actor)
  await tx.audit('admin.access_override', { kind, id: targetId })
}

/**
 * A saved list is complete: whoever is missing loses access, whoever is in it gets it. So a list made from an old state
 * would give back access that somebody has withdrawn since. The caller holds the tree lock.
 */
function refuseOldGrants(before: SaveGrants['before'], now: AccessInfo): void {
  if (!before) return
  const roles = (grants: readonly Grant[]) =>
    grants
      .map(({ subject, role }) => `${subject.kind === 'everyone' ? 'everyone' : subject.id} ${role}`)
      .sort()
      .join()
  if (before.source.id !== now.source.id || roles(before.grants) !== roles(now.grants)) throw stale(['grants'])
}

async function spaceExists(db: Db, id: string): Promise<void> {
  const space = await db
    .selectFrom('spaces')
    .select('id')
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (!space) throw notFound('Space')
}

async function pageExists(db: Db, id: string): Promise<void> {
  const page = await db
    .selectFrom('pages')
    .innerJoin('spaces', 'spaces.id', 'pages.space_id')
    .select('pages.id')
    .where('pages.id', '=', id)
    .where('pages.deleted_at', 'is', null)
    .where('spaces.deleted_at', 'is', null)
    .executeTakeFirst()
  if (!page) throw notFound()
}

/** Reading grants needs any role; administrators may read them to manage access. */
async function requireGrantRead(db: Db, actor: Actor, targetId: string, kind: 'space' | 'page'): Promise<void> {
  if (actor.isAdmin) return kind === 'space' ? spaceExists(db, targetId) : pageExists(db, targetId)
  if (kind === 'space') await requireSpace(db, actor, targetId, 'view')
  else await requirePage(db, actor, targetId, 'view')
}

export const grantRoutes: Routes = (api, ctx) => {
  api.get('/spaces/:id/grants', { schema: { params: Params, response: { 200: AccessInfo } } }, async (request) => {
    await requireGrantRead(ctx.db, request.actor, request.params.id, 'space')
    return spaceAccessInfo(ctx.db, request.params.id)
  })

  api.put(
    '/spaces/:id/grants',
    { schema: { params: Params, body: SaveGrants, response: { 200: AccessInfo } } },
    async (request) =>
      ctx.transaction(request.actor, async (tx) => {
        await lockTree(tx.db)
        await spaceExists(tx.db, request.params.id)
        await requireGrantRight(tx, request.params.id, 'space')
        refuseOldGrants(request.body.before, await spaceAccessInfo(tx.db, request.params.id))
        await setSpaceGrants(tx, request.params.id, request.body.grants)
        return spaceAccessInfo(tx.db, request.params.id)
      }),
  )

  api.get('/pages/:id/grants', { schema: { params: Params, response: { 200: AccessInfo } } }, async (request) => {
    await requireGrantRead(ctx.db, request.actor, request.params.id, 'page')
    return pageAccessInfo(ctx.db, request.actor, request.params.id)
  })

  api.put(
    '/pages/:id/grants',
    { schema: { params: Params, body: SaveGrants, response: { 200: AccessInfo } } },
    async (request) =>
      ctx.transaction(request.actor, async (tx) => {
        await lockTree(tx.db)
        await pageExists(tx.db, request.params.id)
        await requireGrantRight(tx, request.params.id, 'page')
        refuseOldGrants(request.body.before, await pageAccessInfo(tx.db, tx.actor, request.params.id))
        await setPageGrants(tx, request.params.id, request.body.grants)
        return pageAccessInfo(tx.db, tx.actor, request.params.id)
      }),
  )

  api.delete('/pages/:id/grants', { schema: { params: Params, response: { 200: AccessInfo } } }, async (request) =>
    ctx.transaction(request.actor, async (tx) => {
      await lockTree(tx.db)
      await pageExists(tx.db, request.params.id)
      await requireGrantRight(tx, request.params.id, 'page')
      await clearPageGrants(tx, request.params.id)
      return pageAccessInfo(tx.db, tx.actor, request.params.id)
    }),
  )
}
