import {
  CreatedWebhook,
  cursorPage,
  Id,
  Ok,
  SaveWebhook,
  UpdateWebhook,
  Webhook,
  WebhookDelivery,
  WebhookTestResult,
} from '@twigpage/schema/api'
import { z } from 'zod'
import { badRequest, notFound } from '../core/errors.ts'
import { newId } from '../core/ids.ts'
import type { Routes } from '../core/routes.ts'
import { requireWrite } from '../permissions/index.ts'
import { attempt, cleanUp, type DeliverJob, resumeLost } from './deliver.ts'
import { CONSUMER, DELIVER_JOB, DISPATCH_JOB, dispatch, isWebhookEvent } from './dispatch.ts'
import { sendSigned } from './send.ts'
import {
  createWebhook,
  deleteWebhook,
  findWebhook,
  listWebhooks,
  ownerOf,
  rotateSecret,
  secretPurpose,
  toDelivery,
  toWebhook,
  updateWebhook,
} from './service.ts'

export { CONSUMER, dispatch }
export const CLEANUP_JOB = 'webhooks.cleanup'
export const RESUME_JOB = 'webhooks.resume'

const Params = z.object({ id: Id })
const DeliveryQuery = z.object({
  cursor: Id.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  status: z.enum(['pending', 'delivered', 'failed']).optional(),
})

export const routes: Routes = (api, ctx) => {
  const { db } = ctx

  ctx.jobs.define(DISPATCH_JOB, async () => void (await dispatch(ctx)), { schedule: '* * * * *', retryLimit: 1 })
  ctx.jobs.define<DeliverJob>(DELIVER_JOB, (job) => attempt(ctx, job), {
    concurrency: 8,
    // Only for crashes inside an attempt; failed deliveries schedule their own next attempt.
    retryLimit: 2,
    retryDelaySeconds: 30,
    timeoutSeconds: 120,
  })
  ctx.jobs.define(CLEANUP_JOB, async () => void (await cleanUp(ctx)), { schedule: '17 3 * * *' })
  ctx.jobs.define(
    RESUME_JOB,
    async () => {
      const resumed = await resumeLost(ctx)
      if (resumed > 0) ctx.log.warn({ resumed }, 'Webhook deliveries had lost their job')
    },
    { schedule: '9 * * * *' },
  )
  // Only a wake-up call: the dispatcher reads the stored events, so nothing is lost if this is missed.
  ctx.bus.onAny(async (event) => {
    if (event.seq !== null && isWebhookEvent(event.type)) await ctx.jobs.enqueue(DISPATCH_JOB, {}, { key: 'dispatch' })
  })

  api.get('/webhooks', { schema: { response: { 200: z.array(Webhook) } } }, async (request) =>
    listWebhooks(db, request.actor),
  )

  api.post(
    '/webhooks',
    { schema: { body: SaveWebhook, response: { 201: CreatedWebhook } } },
    async (request, reply) => {
      const { row, secret } = await createWebhook(ctx, request.actor, request.body)
      // Starts the event cursor now if this is the first webhook, so the next change is not taken for the past.
      await dispatch(ctx)
      return reply.status(201).send({ ...toWebhook(request.actor, row, await ownerOf(db, row)), secret })
    },
  )

  api.get('/webhooks/:id', { schema: { params: Params, response: { 200: Webhook } } }, async (request) => {
    const row = await findWebhook(db, request.actor, request.params.id)
    return toWebhook(request.actor, row, await ownerOf(db, row))
  })

  api.patch(
    '/webhooks/:id',
    { schema: { params: Params, body: UpdateWebhook, response: { 200: Webhook } } },
    async (request) => {
      const row = await updateWebhook(ctx, request.actor, request.params.id, request.body)
      return toWebhook(request.actor, row, await ownerOf(db, row))
    },
  )

  api.delete('/webhooks/:id', { schema: { params: Params, response: { 200: Ok } } }, async (request) => {
    await deleteWebhook(ctx, request.actor, request.params.id)
    return { ok: true as const }
  })

  api.post(
    '/webhooks/:id/secret',
    { schema: { params: Params, response: { 200: CreatedWebhook } } },
    async (request) => {
      const { row, secret } = await rotateSecret(ctx, request.actor, request.params.id)
      return { ...toWebhook(request.actor, row, await ownerOf(db, row)), secret }
    },
  )

  api.post(
    '/webhooks/:id/test',
    { schema: { params: Params, response: { 200: WebhookTestResult } } },
    async (request) => {
      requireWrite(request.actor)
      const row = await findWebhook(db, request.actor, request.params.id)
      const id = newId()
      const body = JSON.stringify({
        id,
        event: 'webhook.test',
        occurredAt: new Date().toISOString(),
        actor: { id: request.actor.userId, name: request.actor.name, agent: request.actor.agent },
        page: null,
        changes: {},
      })
      return sendSigned({
        url: row.url,
        secret: ctx.secrets.open(row.secret, secretPurpose(row.id)),
        body,
        deliveryId: id,
        event: 'webhook.test',
        allow: ctx.config.OUTBOUND_ALLOW,
        telemetry: ctx.telemetry,
      })
    },
  )

  api.get(
    '/webhooks/:id/deliveries',
    { schema: { params: Params, querystring: DeliveryQuery, response: { 200: cursorPage(WebhookDelivery) } } },
    async (request) => {
      const hook = await findWebhook(db, request.actor, request.params.id)
      const { cursor, limit, status } = request.query
      let query = db
        .selectFrom('webhook_deliveries')
        .selectAll()
        .where('webhook_id', '=', hook.id)
        // Ids grow with time (UUID version 7) and are unique, unlike the creation times of one batch.
        .orderBy('id', 'desc')
        .limit(limit + 1)
      if (status) query = query.where('status', '=', status)
      if (cursor) query = query.where('id', '<', cursor)
      const rows = await query.execute()
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      return {
        items: page.map(toDelivery),
        nextCursor: rows.length > limit && last ? last.id : null,
      }
    },
  )

  api.post(
    '/webhook-deliveries/:id/retry',
    { schema: { params: Params, response: { 200: WebhookDelivery } } },
    async (request) => {
      requireWrite(request.actor)
      const delivery = await db
        .selectFrom('webhook_deliveries')
        .select(['id', 'webhook_id'])
        .where('id', '=', request.params.id)
        .executeTakeFirst()
      if (!delivery) throw notFound('Delivery')
      const updated = await ctx.transaction(request.actor, async (tx) => {
        const hook = await findWebhook(tx.db, request.actor, delivery.webhook_id).catch(() => {
          throw notFound('Delivery')
        })
        if (!hook.enabled) throw badRequest('The webhook is disabled. Enable it first, then send the delivery again.')
        const before = await tx.db
          .selectFrom('webhook_deliveries')
          .select('status')
          .where('id', '=', delivery.id)
          .forUpdate()
          .executeTakeFirstOrThrow()
        const row = await tx.db
          .updateTable('webhook_deliveries')
          .set({ status: 'pending', finished_at: null })
          .where('id', '=', delivery.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        // A delivery that is still being retried keeps its schedule: this attempt only comes earlier.
        const job: DeliverJob = { deliveryId: row.id, attempt: row.attempts + 1, manual: before.status !== 'pending' }
        await ctx.jobs.enqueue(DELIVER_JOB, job, { tx })
        await tx.audit('webhook.delivery_retried', { kind: 'webhook', id: hook.id }, { deliveryId: row.id })
        return row
      })
      return toDelivery(updated)
    },
  )
}
