import { Id, Ok, Placement, RecentPage, TreeNode } from '@twigpage/schema/api'
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing'
import { sql } from 'kysely'
import { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import { badRequest } from '../core/errors.ts'
import type { Routes } from '../core/routes.ts'
import type { Db } from '../db/index.ts'
import { requirePage, requireWrite, visible } from '../permissions/index.ts'
import { nodesFor } from './view.ts'

const Params = z.object({ id: Id })
const PageParams = z.object({ pageId: Id })
/** How many visited pages are kept per person. */
const RECENT_KEPT = 200

/** Only a person has favorites, watches and visits; the system actor has none. */
function personOf(actor: Actor): string {
  if (!actor.userId) throw badRequest('Only people have personal lists.')
  return actor.userId
}

async function favoriteKey(
  db: Db,
  userId: string,
  pageId: string,
  placement: z.infer<typeof Placement>,
): Promise<string> {
  const list = await db
    .selectFrom('favorites')
    .select(['page_id', 'position'])
    .where('user_id', '=', userId)
    .where('page_id', '<>', pageId)
    .orderBy('position')
    .orderBy('page_id')
    .execute()
  const at = (id: string | null | undefined) => {
    const index = list.findIndex((item) => item.page_id === id)
    if (index < 0) throw badRequest('The favorite to place it next to does not exist.')
    return index
  }
  let low: string | null = list.at(-1)?.position ?? null
  let high: string | null = null
  if (placement.after === null) [low, high] = [null, list[0]?.position ?? null]
  else if (placement.after) {
    const i = at(placement.after)
    ;[low, high] = [list[i]!.position, list[i + 1]?.position ?? null]
  } else if (placement.before) {
    const i = at(placement.before)
    ;[low, high] = [list[i - 1]?.position ?? null, list[i]!.position]
  }
  try {
    return generateKeyBetween(low, high)
  } catch {
    // Equal or broken keys: give the list new keys in its current order and try again.
    const keys = generateNKeysBetween(null, null, list.length)
    for (const [i, item] of list.entries())
      await db
        .updateTable('favorites')
        .set({ position: keys[i]! })
        .where('user_id', '=', userId)
        .where('page_id', '=', item.page_id)
        .execute()
    return favoriteKey(db, userId, pageId, placement)
  }
}

export const personalRoutes: Routes = (api, ctx) => {
  api.get('/me/favorites', { schema: { response: { 200: z.array(TreeNode) } } }, async (request) => {
    const userId = personOf(request.actor)
    const rows = await ctx.db
      .selectFrom('favorites')
      .select('page_id')
      .where('user_id', '=', userId)
      .orderBy('position')
      .orderBy('page_id')
      .execute()
    return nodesFor(
      ctx.db,
      request.actor,
      rows.map((row) => row.page_id),
    )
  })

  api.put(
    '/me/favorites/:pageId',
    { schema: { params: PageParams, body: Placement.default({}), response: { 200: Ok } } },
    async (request) => {
      const { actor } = request
      const userId = personOf(actor)
      requireWrite(actor)
      await ctx.transaction(actor, async (tx) => {
        await requirePage(tx.db, actor, request.params.pageId, 'view')
        // One list per person: serialise changes of the same person, so that two requests cannot pick the same key.
        await sql`select pg_advisory_xact_lock(hashtextextended(${`favorites:${userId}`}, 0))`.execute(tx.db)
        const position = await favoriteKey(tx.db, userId, request.params.pageId, request.body)
        await tx.db
          .insertInto('favorites')
          .values({ user_id: userId, page_id: request.params.pageId, position })
          .onConflict((oc) => oc.columns(['user_id', 'page_id']).doUpdateSet({ position }))
          .execute()
      })
      return { ok: true as const }
    },
  )

  api.delete('/me/favorites/:pageId', { schema: { params: PageParams, response: { 200: Ok } } }, async (request) => {
    requireWrite(request.actor)
    await ctx.db
      .deleteFrom('favorites')
      .where('user_id', '=', personOf(request.actor))
      .where('page_id', '=', request.params.pageId)
      .execute()
    return { ok: true as const }
  })

  api.put('/pages/:id/watch', { schema: { params: Params, response: { 200: Ok } } }, async (request) => {
    const userId = personOf(request.actor)
    requireWrite(request.actor)
    await requirePage(ctx.db, request.actor, request.params.id, 'view')
    await ctx.db
      .insertInto('watches')
      .values({ user_id: userId, page_id: request.params.id })
      .onConflict((oc) => oc.doNothing())
      .execute()
    return { ok: true as const }
  })

  api.delete('/pages/:id/watch', { schema: { params: Params, response: { 200: Ok } } }, async (request) => {
    requireWrite(request.actor)
    await ctx.db
      .deleteFrom('watches')
      .where('user_id', '=', personOf(request.actor))
      .where('page_id', '=', request.params.id)
      .execute()
    return { ok: true as const }
  })

  api.post('/pages/:id/visit', { schema: { params: Params, response: { 200: Ok } } }, async (request) => {
    const { actor } = request
    const userId = personOf(actor)
    await requirePage(ctx.db, actor, request.params.id, 'view')
    // Agents read many pages; their reads would push the pages the person opened out of the list.
    if (actor.agent) return { ok: true as const }
    await ctx.db
      .insertInto('page_visits')
      .values({ user_id: userId, page_id: request.params.id, visited_at: new Date() })
      .onConflict((oc) => oc.columns(['user_id', 'page_id']).doUpdateSet({ visited_at: new Date() }))
      .execute()
    await sql`delete from page_visits where user_id = ${userId}::uuid and page_id in (
      select page_id from page_visits where user_id = ${userId}::uuid
      order by visited_at desc offset ${RECENT_KEPT})`.execute(ctx.db)
    return { ok: true as const }
  })

  api.get('/me/recent', { schema: { response: { 200: z.array(RecentPage) } } }, async (request) => {
    const { actor } = request
    const { rows } = await sql<{
      id: string
      title: string
      icon: string | null
      space_id: string
      kind: 'page' | 'database'
      database_id: string | null
      visited_at: Date
    }>`select p.id, p.title, p.icon, p.space_id, p.kind, p.database_id, v.visited_at
      from page_visits v join pages p on p.id = v.page_id
      where v.user_id = ${personOf(actor)}::uuid and p.deleted_at is null
        and ${visible(actor, 'view', 'p.access_root')}
      order by v.visited_at desc limit 50`.execute(ctx.db)
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      icon: row.icon,
      spaceId: row.space_id,
      kind: row.kind,
      databaseId: row.database_id,
      visitedAt: row.visited_at.toISOString(),
    }))
  })
}
