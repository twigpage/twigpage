import { sql } from 'kysely'
import type { AppContext } from '../core/context.ts'
import { newId } from '../core/ids.ts'
import { afterCursor } from '../core/outbox.ts'
import { pageAccess } from '../permissions/index.ts'
import { connectionOnly, DELIVER_JOB } from './dispatch.ts'
import { sendSigned } from './send.ts'
import { ownerActor, secretPurpose } from './service.ts'

/** Seconds to wait after attempt 1, 2, …: about a day from the first to the last attempt. */
export const RETRY_DELAYS = [30, 120, 600, 1800, 3600, 7200, 14_400, 28_800, 28_800]
export const MAX_ATTEMPTS = RETRY_DELAYS.length + 1
const MAX_ERROR_LENGTH = 500

export interface DeliverJob {
  deliveryId: string
  /** The attempt this job makes. A job whose attempt was made by another one meanwhile does nothing. */
  attempt: number
  /** Started by a person: one attempt, and the webhook is never disabled because of it. */
  manual?: boolean
}

/**
 * Why a delivery must not go out any more, or null. Attempts are repeated for about a day after the dispatch: an owner
 * who was disabled or lost access to the page meanwhile must not keep receiving what the page is called.
 */
async function ownerRefusal(ctx: AppContext, ownerId: string, body: unknown): Promise<string | null> {
  const owner = await ownerActor(ctx.db, ownerId)
  if (!owner) return 'The owner of the webhook is disabled.'
  const pageId = (body as { page?: { id?: unknown } | null } | null)?.page?.id
  if (typeof pageId === 'string' && !(await pageAccess(ctx.db, owner, pageId, { allowDeleted: true })))
    return 'The owner of the webhook may no longer see the page.'
  return null
}

/**
 * Makes one attempt. The HTTP request runs outside any transaction, so a slow receiver holds no database connection;
 * the result is written only if no other attempt was recorded meanwhile. Delivery is "at least once": receivers
 * recognise repetitions by the delivery id.
 */
export async function attempt(ctx: AppContext, job: DeliverJob): Promise<void> {
  const row = await ctx.db
    .selectFrom('webhook_deliveries as d')
    .innerJoin('webhooks as w', 'w.id', 'd.webhook_id')
    .select([
      'd.id',
      'd.event',
      'd.body',
      'd.status',
      'd.attempts',
      'd.created_at',
      'w.id as webhook_id',
      'w.url',
      'w.secret',
      'w.enabled',
      'w.owner_id',
    ])
    .where('d.id', '=', job.deliveryId)
    .executeTakeFirst()
  if (!row || row.attempts !== job.attempt - 1) return
  if (row.status !== 'pending') return
  const refusal = !row.enabled ? 'The webhook is disabled.' : await ownerRefusal(ctx, row.owner_id, row.body)
  if (refusal) {
    await ctx.db
      .updateTable('webhook_deliveries')
      .set({ status: 'failed', error: refusal, finished_at: new Date() })
      .where('id', '=', row.id)
      .where('status', '=', 'pending')
      .execute()
    return
  }

  const result = await sendSigned({
    url: row.url,
    secret: ctx.secrets.open(row.secret, secretPurpose(row.webhook_id)),
    body: JSON.stringify(row.body),
    deliveryId: row.id,
    event: row.event,
    allow: ctx.config.OUTBOUND_ALLOW,
    telemetry: ctx.telemetry,
  })
  const now = new Date()
  const error = result.error?.slice(0, MAX_ERROR_LENGTH) ?? null
  const final = !result.ok && (job.manual || job.attempt >= MAX_ATTEMPTS)

  const disabled = await ctx.db.transaction().execute(async (trx) => {
    const updated = await trx
      .updateTable('webhook_deliveries')
      .set({
        attempts: job.attempt,
        status: result.ok ? 'delivered' : final ? 'failed' : 'pending',
        response_status: result.responseStatus,
        error,
        finished_at: result.ok || final ? now : null,
      })
      .where('id', '=', row.id)
      .where('attempts', '=', job.attempt - 1)
      .where('status', '=', 'pending')
      .executeTakeFirst()
    if (Number(updated.numUpdatedRows) === 0) return null
    if (result.ok) {
      await trx.updateTable('webhooks').set({ last_success_at: now }).where('id', '=', row.webhook_id).execute()
      return null
    }
    await trx
      .updateTable('webhooks')
      .set({ last_error_at: now, last_error: error })
      .where('id', '=', row.webhook_id)
      .execute()
    if (!final) {
      await ctx.jobs.enqueue(DELIVER_JOB, { deliveryId: row.id, attempt: job.attempt + 1 } satisfies DeliverJob, {
        tx: connectionOnly(trx),
        delaySeconds: RETRY_DELAYS[job.attempt - 1]!,
      })
      return null
    }
    if (job.manual) return null
    // Failed for about a day without a single success since this delivery began: the receiver is gone or broken.
    const hook = await trx
      .updateTable('webhooks')
      .set({ enabled: false })
      .where('id', '=', row.webhook_id)
      .where('enabled', '=', true)
      .where((eb) => eb.or([eb('last_success_at', 'is', null), eb('last_success_at', '<', row.created_at)]))
      .returning(['id', 'name', 'url', 'owner_id'])
      .executeTakeFirst()
    if (hook)
      await trx
        .insertInto('audit_log')
        .values({
          id: newId(),
          actor_id: null,
          action: 'webhook.disabled',
          target_kind: 'webhook',
          target_id: hook.id,
          // The name, like every entry has it; never the address, whose path may carry a secret.
          data: JSON.stringify({ error, name: hook.name }),
        })
        .execute()
    return hook ?? null
  })
  if (disabled) await tellOwner(ctx, disabled, error)
}

const LOST = 'The attempt was interrupted before it had a result.'

/**
 * Regular: goes on with deliveries that nothing would ever send, because their job is gone. That happens when the server
 * is stopped hard several times during one attempt, when every run of the job fails before it has a result, or when a
 * database is restored without its jobs. The lost attempt counts as made, so this ends as well.
 */
export async function resumeLost(ctx: AppContext): Promise<number> {
  const pending = await ctx.db
    .selectFrom('webhook_deliveries')
    .select(['id', 'attempts'])
    .where('status', '=', 'pending')
    .execute()
  if (pending.length === 0) return 0
  // Read after the deliveries: an attempt that ended in between has changed its delivery, which is then left alone.
  const jobs = await ctx.jobs.unfinished<DeliverJob>(DELIVER_JOB)
  const waiting = new Set(jobs.map((job) => job.deliveryId))
  let resumed = 0
  for (const { id, attempts } of pending) {
    if (waiting.has(id)) continue
    const made = attempts + 1
    const final = made >= MAX_ATTEMPTS
    await ctx.db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable('webhook_deliveries')
        .set({
          attempts: made,
          error: LOST,
          response_status: null,
          ...(final ? { status: 'failed' as const, finished_at: new Date() } : {}),
        })
        .where('id', '=', id)
        .where('attempts', '=', attempts)
        .where('status', '=', 'pending')
        .executeTakeFirst()
      if (Number(updated.numUpdatedRows) === 0) return
      resumed += 1
      if (!final)
        await ctx.jobs.enqueue(DELIVER_JOB, { deliveryId: id, attempt: made + 1 } satisfies DeliverJob, {
          tx: connectionOnly(trx),
        })
    })
  }
  return resumed
}

/** Email is the only channel that reaches the owner outside the app; without it they see the state in the settings. */
async function tellOwner(
  ctx: AppContext,
  hook: { id: string; name: string; url: string; owner_id: string },
  error: string | null,
): Promise<void> {
  ctx.log.warn({ webhookId: hook.id }, 'Webhook disabled after failing for a day')
  if (!ctx.mail.enabled) return
  const owner = await ctx.db
    .selectFrom('users')
    .select(['email', 'disabled_at'])
    .where('id', '=', hook.owner_id)
    .executeTakeFirst()
  if (!owner?.email || owner.disabled_at) return
  const name = hook.name.replace(/[\r\n]+/g, ' ')
  try {
    await ctx.mail.send({
      to: owner.email,
      subject: `Webhook "${name}" was disabled`,
      text: [
        `Deliveries of your webhook "${name}" to ${hook.url} failed for about a day, so it was disabled.`,
        ...(error ? [`Last error: ${error}`] : []),
        '',
        `After fixing the receiver, enable the webhook again (PATCH /api/v1/webhooks/${hook.id} with {"enabled": true}, or in the settings at ${ctx.config.PUBLIC_URL}/settings).`,
        'Failed deliveries can then be sent again with POST /api/v1/webhook-deliveries/<id>/retry.',
      ].join('\n'),
    })
  } catch (failure) {
    // The webhook stays disabled and shows its error; a lost email must not repeat the whole attempt.
    ctx.log.error({ err: failure, webhookId: hook.id }, 'Could not email the owner of a disabled webhook')
  }
}

const RETENTION_DAYS = 30

/**
 * Daily: removes deliveries and stored events older than 30 days. Events stay as long as any consumer has not read
 * them, so that a consumer that was down for a long time still finds everything.
 */
export async function cleanUp(ctx: AppContext): Promise<{ deliveries: number; events: number }> {
  const deliveries = await ctx.db
    .deleteFrom('webhook_deliveries')
    .where('created_at', '<', sql<Date>`now() - make_interval(days => ${RETENTION_DAYS})`)
    .where('status', '<>', 'pending')
    .executeTakeFirst()
  const events = await sql`
    delete from events e where created_at < now() - make_interval(days => ${RETENTION_DAYS})
      and not exists (select 1 from event_cursors c where ${afterCursor})`.execute(ctx.db)
  return { deliveries: Number(deliveries.numDeletedRows), events: Number(events.numAffectedRows ?? 0) }
}
