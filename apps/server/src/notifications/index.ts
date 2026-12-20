import { MarkedRead, MarkRead, type Notification, NotificationList, QueryBoolean } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { afterTimeCursor, encodeTimeCursor, microseconds } from '../core/cursor.ts'
import { badRequest, forbidden } from '../core/errors.ts'
import type { Routes } from '../core/routes.ts'
import { visible } from '../permissions/index.ts'
import {
  announceNewPage,
  EVENTS_JOB,
  NEW_PAGE_JOB,
  type NewPageJob,
  processEvents,
  remindVerifications,
  VERIFICATIONS_JOB,
} from './producers.ts'

export { processEvents, remindVerifications } from './producers.ts'
export { createNotificationService } from './service.ts'

const PAGE_SIZE = 50

/** Notifications about pages the person may no longer see, or that are in the trash, are left out everywhere. */
const visibleTo = (actor: Actor) =>
  sql<boolean>`(n.page_id is null or exists (select 1 from pages p where p.id = n.page_id and p.deleted_at is null
    and ${visible(actor, 'view', 'p.access_root')}))`

async function list(
  ctx: AppContext,
  actor: Actor,
  query: { cursor?: string | undefined; unread?: boolean | undefined; limit: number },
): Promise<NotificationList> {
  const me = actor.userId
  if (!me) return { items: [], unread: 0, nextCursor: null }
  const { rows } = await sql<{
    id: string
    kind: Notification['kind']
    page_id: string | null
    thread_id: string | null
    block_id: string | null
    actor_id: string | null
    agent: boolean
    excerpt: string
    created_at: Date
    micros: string
    read_at: Date | null
    title: string | null
    icon: string | null
  }>`
    select n.id, n.kind, n.page_id, n.thread_id, n.block_id, n.actor_id, n.agent, n.created_at, n.read_at,
      ${microseconds('n.created_at')} as micros, p.title, p.icon,
      -- An assignment names the property. That is for people who see the database, not only its row.
      case when n.kind = 'assigned' and d.id is not null and not ${visible(actor, 'view', 'd.access_root')}
        then '' else n.excerpt end as excerpt
    from notifications n left join pages p on p.id = n.page_id left join pages d on d.id = p.database_id
    where n.user_id = ${me}::uuid and ${visibleTo(actor)}
      ${query.unread ? sql`and n.read_at is null` : sql``}
      ${query.cursor ? sql`and ${afterTimeCursor(query.cursor, 'n.created_at', 'n.id')}` : sql``}
    order by n.created_at desc, n.id desc limit ${query.limit + 1}`.execute(ctx.db)
  const page = rows.slice(0, query.limit)
  const authors = await ctx.users.authors(page.map((row) => ({ userId: row.actor_id, agent: row.agent })))
  const unread = await sql<{ count: number }>`
    select count(*)::int as count from notifications n
    where n.user_id = ${me}::uuid and n.read_at is null and ${visibleTo(actor)}`.execute(ctx.db)
  const last = page.at(-1)
  return {
    items: page.map((row, i) => ({
      id: row.id,
      kind: row.kind,
      page: row.page_id ? { id: row.page_id, title: row.title ?? '', icon: row.icon } : null,
      threadId: row.thread_id,
      blockId: row.block_id,
      author: authors[i]!,
      excerpt: row.excerpt,
      createdAt: row.created_at.toISOString(),
      readAt: row.read_at?.toISOString() ?? null,
    })),
    unread: unread.rows[0]?.count ?? 0,
    nextCursor: rows.length > query.limit && last ? encodeTimeCursor(last.micros, last.id) : null,
  }
}

export const routes: Routes = (api, ctx) => {
  api.get(
    '/notifications',
    {
      schema: {
        querystring: z.object({
          cursor: z.string().max(200).optional(),
          unread: QueryBoolean.optional(),
          limit: z.coerce.number().int().min(1).max(100).default(PAGE_SIZE),
        }),
        response: { 200: NotificationList },
      },
    },
    (request) => list(ctx, request.actor, request.query),
  )

  api.post('/notifications/read', { schema: { body: MarkRead, response: { 200: MarkedRead } } }, async (request) => {
    const { actor } = request
    const { ids, all } = request.body
    if (!all && !ids?.length) throw badRequest('Name the notifications, or set `all`.')
    if (actor.scope === 'read') throw forbidden('This token can only read.')
    const me = actor.userId
    if (!me) throw forbidden()
    const marked = await ctx.transaction(actor, async (tx) => {
      // Those of pages that are hidden by now are marked as well, but nobody is told about them.
      const { rows } = await sql<{ count: number }>`select count(*)::int as count from notifications n
        where n.user_id = ${me}::uuid and n.read_at is null and ${visibleTo(actor)}
          ${all ? sql`` : sql`and n.id = any(${ids!}::uuid[])`}`.execute(tx.db)
      let update = tx.db
        .updateTable('notifications')
        .set({ read_at: new Date() })
        .where('user_id', '=', me)
        .where('read_at', 'is', null)
      if (!all) update = update.where('id', 'in', ids!)
      const result = await update.executeTakeFirst()
      if (Number(result.numUpdatedRows) > 0) await tx.emit('notifications.changed', { userIds: [me] })
      return rows[0]!.count
    })
    return { ok: true as const, marked }
  })

  ctx.jobs.define(EVENTS_JOB, () => processEvents(ctx), { schedule: '* * * * *', retryLimit: 5, timeoutSeconds: 600 })
  ctx.jobs.define<NewPageJob>(NEW_PAGE_JOB, (job) => announceNewPage(ctx, job), { retryLimit: 5, retryBackoff: true })
  ctx.jobs.define(VERIFICATIONS_JOB, () => remindVerifications(ctx), { schedule: '23 6 * * *', retryLimit: 3 })
  // Stored events are the truth; the live event only says that there is something to do.
  ctx.bus.on(['page.content_changed', 'properties.changed', 'publish.finished'], async () => {
    await ctx.jobs.enqueue(EVENTS_JOB, {}, { key: EVENTS_JOB })
  })
}
