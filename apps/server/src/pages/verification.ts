import { Id, Ok, SetVerification, Verification } from '@twigpage/schema/api'
import { z } from 'zod'
import { badRequest } from '../core/errors.ts'
import type { Routes } from '../core/routes.ts'
import { requirePage, usersWithAccess } from '../permissions/index.ts'
import { verificationOf } from './view.ts'

const Params = z.object({ id: Id })
const DAY = 86_400_000

/**
 * Owners are reminded by the daily job of the notifications module. It reads `expires_at` and `reminded_at`: every
 * change here clears `reminded_at`, so that a new expiry is announced again.
 */
export const verificationRoutes: Routes = (api, ctx) => {
  api.put(
    '/pages/:id/verification',
    { schema: { params: Params, body: SetVerification, response: { 200: Verification } } },
    async (request) => {
      const { id } = request.params
      const { ownerId, verified, expiresInDays } = request.body
      return ctx.transaction(request.actor, async (tx) => {
        const { page } = await requirePage(tx.db, tx.actor, id, 'edit', { lock: true })
        if (!(await usersWithAccess(tx.db, page.access_root, [ownerId])).has(ownerId))
          throw badRequest('The owner must be an active person who can see the page.')
        const now = new Date()
        const values = {
          owner_id: ownerId,
          verified_at: verified ? now : null,
          verified_by: verified ? tx.actor.userId : null,
          expires_at: verified && expiresInDays !== null ? new Date(now.getTime() + expiresInDays * DAY) : null,
          reminded_at: null,
        }
        await tx.db
          .insertInto('verifications')
          .values({ page_id: id, ...values })
          .onConflict((oc) => oc.column('page_id').doUpdateSet(values))
          .execute()
        await tx.emit('page.updated', {
          pageId: id,
          spaceId: page.space_id,
          parentId: page.parent_id,
          fields: ['verification'],
        })
        return (await verificationOf(tx.db, id))!
      })
    },
  )

  api.delete('/pages/:id/verification', { schema: { params: Params, response: { 200: Ok } } }, async (request) => {
    await ctx.transaction(request.actor, async (tx) => {
      const { page } = await requirePage(tx.db, tx.actor, request.params.id, 'edit', { lock: true })
      await tx.db.deleteFrom('verifications').where('page_id', '=', page.id).execute()
      await tx.emit('page.updated', {
        pageId: page.id,
        spaceId: page.space_id,
        parentId: page.parent_id,
        fields: ['verification'],
      })
    })
    return { ok: true as const }
  })
}
