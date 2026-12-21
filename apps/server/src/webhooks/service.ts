import type { SaveWebhook, UpdateWebhook, Webhook, WebhookDelivery } from '@twigpage/schema/api'
import type { Selectable } from 'kysely'
import type { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { badRequest, forbidden, notFound } from '../core/errors.ts'
import { newId, randomToken } from '../core/ids.ts'
import { refuseStale } from '../core/stale.ts'
import type { Db } from '../db/index.ts'
import type { WebhookDeliveriesTable, WebhooksTable } from '../db/types.ts'
import { pageAccess, requireSpace, requireWrite } from '../permissions/index.ts'
import { checkTargetUrl } from './send.ts'

export type WebhookRow = Selectable<WebhooksTable>
export type DeliveryRow = Selectable<WebhookDeliveriesTable>

/** The secret is bound to the webhook, so a sealed secret cannot be copied to another one. */
export const secretPurpose = (webhookId: string) => `webhook-secret:${webhookId}`
const newSecret = () => `whsec_${randomToken(32)}`

export const isOwner = (actor: Actor, row: Pick<WebhookRow, 'owner_id'>) => actor.userId === row.owner_id

/** Only its owner sees the whole address: paths and queries often carry a secret of the receiver. */
export function toWebhook(
  actor: Actor,
  row: WebhookRow,
  owner?: { id: string; name: string; kind: 'person' | 'service'; avatar_url: string | null } | null,
): Webhook {
  return {
    id: row.id,
    name: row.name,
    url: isOwner(actor, row) ? row.url : `${new URL(row.url).origin}/…`,
    events: row.events as Webhook['events'],
    scopeId: row.scope_id,
    enabled: row.enabled,
    createdAt: row.created_at.toISOString(),
    lastSuccessAt: row.last_success_at?.toISOString() ?? null,
    lastErrorAt: row.last_error_at?.toISOString() ?? null,
    lastError: row.last_error,
    ...(owner === undefined
      ? {}
      : { owner: owner && { id: owner.id, name: owner.name, kind: owner.kind, avatarUrl: owner.avatar_url } }),
  }
}

export const toDelivery = (row: DeliveryRow): WebhookDelivery => ({
  id: row.id,
  event: row.event as WebhookDelivery['event'],
  createdAt: row.created_at.toISOString(),
  attempts: row.attempts,
  status: row.status,
  responseStatus: row.response_status,
  error: row.error,
})

/** Lists webhooks with their owners. Administrators see all, everybody else their own. */
export async function listWebhooks(db: Db, actor: Actor): Promise<Webhook[]> {
  let query = db
    .selectFrom('webhooks')
    .leftJoin('users', 'users.id', 'webhooks.owner_id')
    .selectAll('webhooks')
    .select(['users.name as owner_name', 'users.kind as owner_kind', 'users.avatar_url as owner_avatar'])
    .orderBy('webhooks.created_at')
  if (!actor.isAdmin) query = query.where('webhooks.owner_id', '=', actor.userId)
  const rows = await query.execute()
  return rows.map((row) =>
    toWebhook(
      actor,
      row,
      row.owner_name === null
        ? null
        : { id: row.owner_id, name: row.owner_name, kind: row.owner_kind!, avatar_url: row.owner_avatar },
    ),
  )
}

/**
 * The webhook, if the actor may manage it: its owner, or an administrator. Others get `not_found`, so that ids of
 * other people's webhooks reveal nothing.
 */
export async function findWebhook(db: Db, actor: Actor, id: string, lock = false): Promise<WebhookRow> {
  let query = db.selectFrom('webhooks').selectAll().where('id', '=', id)
  if (lock) query = query.forUpdate()
  const row = await query.executeTakeFirst()
  if (!row || (row.owner_id !== actor.userId && !actor.isAdmin)) throw notFound('Webhook')
  return row
}

export async function ownerOf(db: Db, row: WebhookRow) {
  const owner = await db
    .selectFrom('users')
    .select(['id', 'name', 'kind', 'avatar_url'])
    .where('id', '=', row.owner_id)
    .executeTakeFirst()
  return owner ?? null
}

/**
 * Where a webhook sends what is decided by its owner alone, because the events carry what the owner may see. An
 * administrator who could redirect it would read pages without having been given access.
 */
function requireOwner(actor: Actor, row: WebhookRow): void {
  if (!isOwner(actor, row))
    throw forbidden('Only the owner can change the address, events, scope or secret of this webhook.')
}

/** A scope must be a page or space the owner can see now; anything else would look like an existing hidden page. */
async function checkScope(db: Db, owner: Actor, scopeId: string | null): Promise<void> {
  if (scopeId === null) return
  const page = await pageAccess(db, owner, scopeId)
  if (page) return
  try {
    await requireSpace(db, owner, scopeId, 'view')
  } catch {
    throw notFound('Page or space for the scope')
  }
}

function checkUrl(ctx: AppContext, url: string): void {
  const problem = checkTargetUrl(url, ctx.config.OUTBOUND_ALLOW)
  if (problem) throw badRequest(problem)
}

export async function createWebhook(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof SaveWebhook>,
): Promise<{ row: WebhookRow; secret: string }> {
  requireWrite(actor)
  if (!actor.userId) throw badRequest('Webhooks belong to a person or service account.')
  checkUrl(ctx, input.url)
  await checkScope(ctx.db, actor, input.scopeId)
  const id = newId()
  const secret = newSecret()
  const row = await ctx.transaction(actor, async (tx) => {
    const created = await tx.db
      .insertInto('webhooks')
      .values({
        id,
        owner_id: actor.userId!,
        name: input.name,
        url: input.url,
        secret: ctx.secrets.seal(secret, secretPurpose(id)),
        events: [...new Set(input.events)],
        scope_id: input.scopeId,
        enabled: input.enabled,
        // The clock of this process, like the times of events: dispatch compares the two.
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    // Only the origin: paths and queries of webhook addresses often carry the receiver's secret.
    await tx.audit(
      'webhook.created',
      { kind: 'webhook', id },
      { origin: new URL(input.url).origin, events: input.events },
    )
    return created
  })
  return { row, secret }
}

export async function updateWebhook(
  ctx: AppContext,
  actor: Actor,
  id: string,
  input: z.output<typeof UpdateWebhook>,
): Promise<WebhookRow> {
  requireWrite(actor)
  return ctx.transaction(actor, async (tx) => {
    const row = await findWebhook(tx.db, actor, id, true)
    // Compared with what this person sees, so that nobody finds out a hidden address by trying.
    refuseStale(input.before, toWebhook(actor, row))
    if (input.url !== undefined || input.events !== undefined || input.scopeId !== undefined) requireOwner(actor, row)
    if (input.url !== undefined) checkUrl(ctx, input.url)
    if (input.scopeId !== undefined && input.scopeId !== row.scope_id) {
      // The scope is checked with the owner's permissions: they decide what the webhook receives.
      const owner = await ownerActor(tx.db, row.owner_id)
      if (!owner) throw badRequest('The owner of this webhook is disabled.')
      await checkScope(tx.db, owner, input.scopeId)
    }
    const enabling = input.enabled === true && !row.enabled
    const updated = await tx.db
      .updateTable('webhooks')
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(input.events !== undefined ? { events: [...new Set(input.events)] } : {}),
        ...(input.scopeId !== undefined ? { scope_id: input.scopeId } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        // Enabling again starts with a clean slate, so the old error does not disable it at once.
        ...(enabling ? { last_error: null, last_error_at: null } : {}),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow()
    await tx.audit(
      'webhook.updated',
      { kind: 'webhook', id },
      { fields: Object.keys(input).filter((key) => key !== 'before') },
    )
    return updated
  })
}

export async function deleteWebhook(ctx: AppContext, actor: Actor, id: string): Promise<void> {
  requireWrite(actor)
  await ctx.transaction(actor, async (tx) => {
    const { name } = await findWebhook(tx.db, actor, id, true)
    await tx.db.deleteFrom('webhooks').where('id', '=', id).execute()
    await tx.audit('webhook.deleted', { kind: 'webhook', id }, { name })
  })
}

export async function rotateSecret(
  ctx: AppContext,
  actor: Actor,
  id: string,
): Promise<{ row: WebhookRow; secret: string }> {
  requireWrite(actor)
  const secret = newSecret()
  const row = await ctx.transaction(actor, async (tx) => {
    requireOwner(actor, await findWebhook(tx.db, actor, id, true))
    const updated = await tx.db
      .updateTable('webhooks')
      .set({ secret: ctx.secrets.seal(secret, secretPurpose(id)) })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow()
    await tx.audit('webhook.secret_replaced', { kind: 'webhook', id })
    return updated
  })
  return { row, secret }
}

/** The owner as a reader: webhooks never need more than seeing pages. Null if the account is disabled or gone. */
export async function ownerActor(db: Db, ownerId: string): Promise<Actor | null> {
  const user = await db
    .selectFrom('users')
    .select(['id', 'name', 'is_admin', 'disabled_at'])
    .where('id', '=', ownerId)
    .executeTakeFirst()
  if (!user || user.disabled_at) return null
  return {
    kind: 'user',
    userId: user.id,
    name: user.name,
    isAdmin: user.is_admin,
    groupIds: [],
    agent: false,
    scope: 'read',
    sessionId: null,
    tokenId: null,
  }
}
