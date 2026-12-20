import { pageSegment, WEBHOOK_EVENTS, type WebhookEvent } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { type Actor, systemActor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { newId } from '../core/ids.ts'
import { consumeAll, type StoredEvent } from '../core/outbox.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db, PageRow } from '../db/index.ts'
import { pageAccess, visible } from '../permissions/index.ts'
import { ownerActor, type WebhookRow } from './service.ts'

export const CONSUMER = 'webhooks'
export const DISPATCH_JOB = 'webhooks.dispatch'
export const DELIVER_JOB = 'webhooks.deliver'

const SUBSCRIBABLE: ReadonlySet<string> = new Set(WEBHOOK_EVENTS)
export const isWebhookEvent = (type: string): type is WebhookEvent => SUBSCRIBABLE.has(type)

/**
 * What a receiver gets. Small on purpose: what happened, to which page, by whom. Receivers load content through the API
 * with their own token, which applies permissions once more.
 */
export interface DeliveryBody {
  id: string
  event: WebhookEvent
  occurredAt: string
  actor: { id: string; name: string; agent: boolean } | null
  page: { id: string; title: string; url: string; spaceId: string; parentId: string | null; deleted: boolean } | null
  /** Only what the event is about: changed fields, comment ids, the old place of a moved page, a publishing run. */
  changes: Record<string, unknown>
}

interface Facts {
  ctx: AppContext
  db: Db
  owners: Map<string, Actor | null>
  actors: Map<string, { id: string; name: string } | null>
}

async function owner(facts: Facts, ownerId: string): Promise<Actor | null> {
  if (!facts.owners.has(ownerId)) facts.owners.set(ownerId, await ownerActor(facts.db, ownerId))
  return facts.owners.get(ownerId)!
}

async function actorOf(facts: Facts, event: StoredEvent): Promise<DeliveryBody['actor']> {
  if (!event.actor_id) return null
  if (!facts.actors.has(event.actor_id)) {
    const user = await facts.db
      .selectFrom('users')
      .select(['id', 'name'])
      .where('id', '=', event.actor_id)
      .executeTakeFirst()
    facts.actors.set(event.actor_id, user ?? null)
  }
  const user = facts.actors.get(event.actor_id)
  return user ? { id: user.id, name: user.name, agent: event.agent } : null
}

/** The page an event is about. `publish.finished` concerns the root page of its site. */
async function subjectPageId(db: Db, event: StoredEvent): Promise<string | null> {
  if (event.page_id) return event.page_id
  if (event.type === 'publish.finished') {
    const site = await db
      .selectFrom('publish_sites')
      .select('root_page_id')
      .where('id', '=', String(event.data['siteId']))
      .executeTakeFirst()
    return site?.root_page_id ?? null
  }
  return null
}

/** Ids of the page and every page above it. */
async function lineage(db: Db, pageId: string): Promise<Set<string>> {
  const { rows } = await sql<{ id: string }>`
    with recursive up as (
      select id, parent_id from pages where id = ${pageId}::uuid
      union select p.id, p.parent_id from pages p join up on p.id = up.parent_id
    ) select id from up`.execute(db)
  return new Set(rows.map((row) => row.id))
}

async function inScope(db: Db, scopeId: string, page: PageRow, event: StoredEvent): Promise<boolean> {
  if (page.space_id === scopeId || (await lineage(db, page.id)).has(scopeId)) return true
  // A page moved out of the scope is still news for the old place.
  if (event.type === 'page.moved') {
    const { oldSpaceId, oldParentId } = event.data as { oldSpaceId?: string; oldParentId?: string | null }
    if (oldSpaceId === scopeId) return true
    if (oldParentId && (await lineage(db, oldParentId)).has(scopeId)) return true
  }
  return false
}

/** An id of another page is only passed on if the owner may see that page. */
async function visibleId(db: Db, actor: Actor, pageId: unknown): Promise<string | null> {
  if (typeof pageId !== 'string') return null
  return (await pageAccess(db, actor, pageId, { allowDeleted: true })) ? pageId : null
}

async function changesFor(facts: Facts, actor: Actor, event: StoredEvent): Promise<Record<string, unknown>> {
  const data = event.data
  switch (event.type) {
    case 'page.updated':
      return { fields: data['fields'] ?? [] }
    case 'page.moved':
      return {
        from: { spaceId: data['oldSpaceId'] ?? null, parentId: await visibleId(facts.db, actor, data['oldParentId']) },
      }
    case 'page.deleted':
    case 'page.restored': {
      // Only pages the owner may see: the number must not reveal hidden pages below.
      const ids = Array.isArray(data['pageIds']) ? (data['pageIds'] as string[]) : []
      if (ids.length === 0) return { pageCount: 1 }
      const { rows } = await sql<{ n: number }>`select count(*)::int as n from pages
        where id = any(${ids}::uuid[]) and ${visible(actor, 'view', 'pages.access_root')}`.execute(facts.db)
      return { pageCount: rows[0]?.n ?? 0 }
    }
    case 'page.content_changed':
      return { revision: data['revision'] ?? null }
    case 'properties.changed': {
      const ids = Array.isArray(data['fields']) ? (data['fields'] as string[]) : []
      const databaseId = String(data['databaseId'] ?? '')
      const names =
        ids.length && databaseId
          ? await facts.db
              .selectFrom('properties')
              .select(['id', 'name'])
              .where('database_id', '=', databaseId)
              .where('id', 'in', ids)
              .execute()
          : []
      const byId = new Map(names.map((row) => [row.id, row.name]))
      return { databaseId, properties: ids.map((id) => ({ id, name: byId.get(id) ?? null })) }
    }
    case 'comment.created':
      return { threadId: data['threadId'] ?? null, commentId: data['commentId'] ?? null }
    case 'comment.resolved':
      return { threadId: data['threadId'] ?? null, resolved: data['resolved'] ?? null }
    case 'publish.finished':
      return { siteId: data['siteId'] ?? null, runId: data['runId'] ?? null, succeeded: data['succeeded'] ?? null }
    default:
      return {}
  }
}

/**
 * The body for one webhook, or null if its owner may not see the page now or it is outside the scope. Decided at the
 * time of dispatch, so that a permission withdrawn in the meantime counts.
 */
async function bodyFor(
  facts: Facts,
  hook: WebhookRow,
  event: StoredEvent,
  deliveryId: string,
): Promise<DeliveryBody | null> {
  const actor = await owner(facts, hook.owner_id)
  if (!actor) return null
  const pageId = await subjectPageId(facts.db, event)
  if (!pageId) return null
  const access = await pageAccess(facts.db, actor, pageId, { allowDeleted: true })
  if (!access) return null
  const page = access.page
  if (hook.scope_id && !(await inScope(facts.db, hook.scope_id, page, event))) return null
  return {
    id: deliveryId,
    event: event.type as WebhookEvent,
    occurredAt: event.created_at.toISOString(),
    actor: await actorOf(facts, event),
    page: {
      id: page.id,
      title: page.title,
      url: `${facts.ctx.config.PUBLIC_URL}/p/${pageSegment(page.id, page.title)}`,
      spaceId: page.space_id,
      parentId: await visibleId(facts.db, actor, page.parent_id),
      deleted: page.deleted_at !== null,
    },
    changes: await changesFor(facts, actor, event),
  }
}

/**
 * `consumeAll` hands over a bare connection, while `jobs.enqueue` takes a `Tx`. The job queue only uses its connection,
 * so everything else refuses loudly instead of acting without the guarantees of a real `Tx`.
 */
export function connectionOnly(db: Db): Tx {
  const refuse = (): never => {
    throw new Error('Only the connection of this transaction is available here')
  }
  return {
    db,
    actor: systemActor('Webhooks'),
    emit: refuse,
    emitMany: refuse,
    afterCommit: refuse,
    audit: refuse,
  }
}

/**
 * Turns stored events into deliveries. Runs in the transaction that moves the cursor, so a crash leaves either both or
 * neither, and the delivery jobs are only queued if the deliveries exist.
 */
export async function handleEvents(ctx: AppContext, events: StoredEvent[], trx: Db): Promise<void> {
  const relevant = events.filter((event) => isWebhookEvent(event.type))
  if (relevant.length === 0) return
  const hooks = await trx.selectFrom('webhooks').selectAll().where('enabled', '=', true).execute()
  if (hooks.length === 0) return
  const facts: Facts = { ctx, db: trx, owners: new Map(), actors: new Map() }
  for (const event of relevant) {
    for (const hook of hooks) {
      if (!hook.events.includes(event.type)) continue
      // Events from before the webhook existed are not its business, even if they are dispatched only now.
      if (event.created_at < hook.created_at) continue
      const id = newId()
      const body = await bodyFor(facts, hook, event, id)
      if (!body) continue
      const inserted = await trx
        .insertInto('webhook_deliveries')
        .values({ id, webhook_id: hook.id, event_seq: event.seq, event: event.type, body: JSON.stringify(body) })
        .onConflict((oc) => oc.columns(['webhook_id', 'event_seq']).doNothing())
        .returning('id')
        .executeTakeFirst()
      if (inserted) await ctx.jobs.enqueue(DELIVER_JOB, { deliveryId: id, attempt: 1 }, { tx: connectionOnly(trx) })
    }
  }
}

/** Handles all stored events that are ready. Returns how many there were. */
export function dispatch(ctx: AppContext): Promise<number> {
  return consumeAll(ctx, CONSUMER, (events, trx) => handleEvents(ctx, events, trx))
}
