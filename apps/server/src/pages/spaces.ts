import {
  CreateSpace,
  DeleteSpaceQuery,
  type Grant,
  Id,
  Ok,
  type Role,
  Space,
  TopLevel,
  TopLevelsQuery,
  TreeNode,
  TreeQuery,
  UpdateSpace,
} from '@twigpage/schema/api'
import { sql } from 'kysely'
import { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import { badRequest, notFound } from '../core/errors.ts'
import { newId } from '../core/ids.ts'
import type { Routes } from '../core/routes.ts'
import type { Db } from '../db/index.ts'
import {
  requireAdmin,
  requirePage,
  requireSpace,
  rolesOnTargets,
  setSpaceGrants,
  visible,
} from '../permissions/index.ts'
import { rebuildLanguage } from '../search/language.ts'
import { keyAfter } from './positions.ts'
import { IN_TREE, type NodeRow, nodeColumns, nodesFor, toTreeNodes, visibleAncestors } from './view.ts'

const Params = z.object({ id: Id })

interface SpaceRow {
  id: string
  name: string
  icon: string | null
  description: string | null
  language: string
}

const toSpace = (row: SpaceRow, role: Role | null): Space => ({
  id: row.id,
  name: row.name,
  icon: row.icon,
  description: row.description,
  language: row.language,
  role,
})

/**
 * Spaces the actor has a role on, plus spaces where the actor sees at least one page (with role null). Administrators
 * see every space, because they manage them and may grant themselves access.
 */
async function listSpaces(db: Db, actor: Actor): Promise<Space[]> {
  const everything = actor.isAdmin || actor.kind === 'system'
  const { rows } = await sql<SpaceRow>`select s.id, s.name, s.icon, s.description, s.language::text as language
    from spaces s where s.deleted_at is null and (${everything}
      or ${visible(actor, 'view', 's.id')}
      or exists (select 1 from pages p where p.space_id = s.id and p.deleted_at is null
        and ${visible(actor, 'view', 'p.access_root')}))
    order by s.position, s.name, s.id`.execute(db)
  const roles = await rolesOnTargets(
    db,
    actor,
    rows.map((row) => row.id),
  )
  return rows.map((row) => toSpace(row, roles.get(row.id) ?? null))
}

/**
 * The given spaces the actor may see. A space is visible if the actor has a role on it or sees any page in it.
 * Administrators see every space in the list, so they get its tree too, with only the pages they may see.
 */
async function visibleSpaces(db: Db, actor: Actor, spaceIds: readonly string[]): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`select s.id from spaces s
    where s.id = any(${spaceIds as string[]}::uuid[]) and s.deleted_at is null
      and (${actor.isAdmin} or ${visible(actor, 'view', 's.id')}
        or exists (select 1 from pages p where p.space_id = s.id and p.deleted_at is null
          and ${visible(actor, 'view', 'p.access_root')}))`.execute(db)
  return rows.map((row) => row.id)
}

async function requireVisibleSpace(db: Db, actor: Actor, spaceId: string): Promise<void> {
  if ((await visibleSpaces(db, actor, [spaceId])).length === 0) throw notFound('Space')
}

async function checkLanguage(db: Db, language: string | undefined): Promise<void> {
  if (language === undefined) return
  const { rows } = await sql<{
    found: boolean
  }>`select exists (select 1 from pg_ts_config where cfgname = ${language}) as found`.execute(db)
  if (!rows[0]!.found) throw badRequest('Unknown search language.')
}

/**
 * Pages without a parent. Pages whose parent is hidden from the actor appear at the top level as well. Only a page with
 * its own grants can have a hidden parent; saying so spares the look at the parent of every other page of the space.
 */
const atTopLevel = (actor: Actor) => sql<boolean>`(p.parent_id is null
  or p.restricted and not exists (select 1 from pages par where par.id = p.parent_id
    and ${visible(actor, 'view', 'par.access_root')}))`

/** Children of one level of the tree that the actor sees, in order. */
async function treeLevel(db: Db, actor: Actor, spaceId: string, parentId: string | null): Promise<TreeNode[]> {
  const level = parentId ? sql`p.parent_id = ${parentId}::uuid` : atTopLevel(actor)
  const { rows } = await sql<NodeRow>`select ${nodeColumns(actor)} from pages p
    where p.space_id = ${spaceId}::uuid and ${IN_TREE('p')} and ${level}
      and ${visible(actor, 'view', 'p.access_root')}
    order by p.position, p.id`.execute(db)
  return toTreeNodes(db, actor, rows)
}

/** The top level of several spaces, each the same as `treeLevel` gives it. Spaces the actor may not see are left out. */
async function topLevels(db: Db, actor: Actor, wanted: readonly string[]): Promise<TopLevel[]> {
  const spaceIds = await visibleSpaces(db, actor, wanted)
  if (spaceIds.length === 0) return []
  const { rows } = await sql<NodeRow>`select ${nodeColumns(actor)} from pages p
    where p.space_id = any(${spaceIds}::uuid[]) and ${IN_TREE('p')} and ${atTopLevel(actor)}
      and ${visible(actor, 'view', 'p.access_root')}
    order by p.position, p.id`.execute(db)
  const pages = new Map<string, TreeNode[]>(spaceIds.map((id) => [id, []]))
  for (const node of await toTreeNodes(db, actor, rows)) pages.get(node.spaceId)!.push(node)
  return [...pages].map(([spaceId, nodes]) => ({ spaceId, pages: nodes }))
}

export const spaceRoutes: Routes = (api, ctx) => {
  api.get('/spaces', { schema: { response: { 200: z.array(Space) } } }, async (request) =>
    listSpaces(ctx.db, request.actor),
  )

  api.post('/spaces', { schema: { body: CreateSpace, response: { 200: Space } } }, async (request) => {
    const { actor } = request
    requireAdmin(actor)
    const { grants: extra = [], ...input } = request.body
    await checkLanguage(ctx.db, input.language)
    const grants: Grant[] = extra.filter((g) => !(g.subject.kind === 'user' && g.subject.id === actor.userId))
    if (actor.userId) grants.unshift({ subject: { kind: 'user', id: actor.userId }, role: 'full' })
    return ctx.transaction(actor, async (tx) => {
      const last = await tx.db
        .selectFrom('spaces')
        .select('position')
        .orderBy('position', 'desc')
        .limit(1)
        .executeTakeFirst()
      const id = newId()
      const row = await tx.db
        .insertInto('spaces')
        .values({
          id,
          name: input.name,
          icon: input.icon ?? null,
          description: input.description ?? null,
          ...(input.language ? { language: input.language } : {}),
          position: keyAfter(last?.position ?? null),
          created_by: actor.userId,
        })
        .returning(['id', 'name', 'icon', 'description', sql<string>`language::text`.as('language')])
        .executeTakeFirstOrThrow()
      await tx.audit('space.created', { kind: 'space', id }, { name: row.name })
      await setSpaceGrants(tx, id, grants)
      await tx.emit('space.changed', { spaceId: id })
      return toSpace(row, 'full')
    })
  })

  api.patch(
    '/spaces/:id',
    { schema: { params: Params, body: UpdateSpace, response: { 200: Space } } },
    async (request) => {
      const { id } = request.params
      await checkLanguage(ctx.db, request.body.language)
      return ctx.transaction(request.actor, async (tx) => {
        const role = await requireSpace(tx.db, tx.actor, id, 'full')
        const { name, icon, description, language } = request.body
        const changes = {
          ...(name !== undefined ? { name } : {}),
          ...(icon !== undefined ? { icon } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(language !== undefined ? { language } : {}),
        }
        if (Object.keys(changes).length > 0) {
          const before = await tx.db
            .selectFrom('spaces')
            .select(['name', 'icon', 'description', sql<string>`language::text`.as('language')])
            .where('id', '=', id)
            .executeTakeFirstOrThrow()
          await tx.db.updateTable('spaces').set(changes).where('id', '=', id).execute()
          if (language !== undefined && language !== before.language) await rebuildLanguage(ctx, tx, { spaceId: id })
          await tx.emit('space.changed', { spaceId: id })
          const fields = Object.entries(changes)
            .filter(([key, value]) => before[key as keyof typeof before] !== value)
            .map(([key]) => key)
          if (fields.length > 0)
            await tx.audit(
              'space.updated',
              { kind: 'space', id },
              { fields, ...(fields.includes('name') ? { name, oldName: before.name } : {}) },
            )
        }
        const row = await tx.db
          .selectFrom('spaces')
          .select(['id', 'name', 'icon', 'description', sql<string>`language::text`.as('language')])
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
        return toSpace(row, role)
      })
    },
  )

  api.delete(
    '/spaces/:id',
    {
      schema: {
        summary: 'Delete a space',
        description:
          'Needs full access to the space. `confirm` repeats its name. From then on nobody sees the space or its pages. Administrators restore it, or delete it for good, see `/admin/deleted-spaces`.',
        params: Params,
        querystring: DeleteSpaceQuery,
        response: { 200: Ok },
      },
    },
    async (request) => {
      const { id } = request.params
      const pageIds = await ctx.transaction(request.actor, async (tx) => {
        await requireSpace(tx.db, tx.actor, id, 'full')
        const space = await tx.db
          .selectFrom('spaces')
          .select('name')
          .where('id', '=', id)
          .where('deleted_at', 'is', null)
          .forUpdate()
          .executeTakeFirst()
        // Somebody else was faster.
        if (!space) throw notFound('Space')
        if (request.query.confirm !== space.name) throw badRequest('Type the name of the space to confirm.')
        await tx.db
          .updateTable('spaces')
          .set({ deleted_at: new Date(), deleted_by: tx.actor.userId })
          .where('id', '=', id)
          .execute()
        await tx.audit('space.deleted', { kind: 'space', id }, { name: space.name })
        await tx.emit('space.changed', { spaceId: id })
        await tx.emit('access.changed', { targetIds: [id], userIds: null })
        const pages = await tx.db.selectFrom('pages').select('id').where('space_id', '=', id).execute()
        return pages.map((page) => page.id)
      })
      if (pageIds.length > 0)
        await ctx.docs
          .disconnect(pageIds, 'access')
          .catch((error: unknown) => ctx.log.error({ err: error }, 'Could not end connections of a deleted space'))
      return { ok: true as const }
    },
  )

  api.get(
    '/spaces/:id/tree',
    { schema: { params: Params, querystring: TreeQuery, response: { 200: z.array(TreeNode) } } },
    async (request) => {
      const { actor } = request
      const parentId = request.query.parentId ?? null
      if (parentId) {
        const { page } = await requirePage(ctx.db, actor, parentId, 'view')
        if (page.space_id !== request.params.id) throw notFound()
      } else await requireVisibleSpace(ctx.db, actor, request.params.id)
      return treeLevel(ctx.db, actor, request.params.id, parentId)
    },
  )

  api.get('/tree', { schema: { querystring: TopLevelsQuery, response: { 200: z.array(TopLevel) } } }, async (request) =>
    topLevels(ctx.db, request.actor, request.query.spaceIds),
  )

  api.get('/pages/:id/path', { schema: { params: Params, response: { 200: z.array(TreeNode) } } }, async (request) => {
    await requirePage(ctx.db, request.actor, request.params.id, 'view')
    return nodesFor(ctx.db, request.actor, await visibleAncestors(ctx.db, request.actor, request.params.id))
  })
}
