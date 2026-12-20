import { sql } from 'kysely'
import { systemActor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { consumeAll, type StoredEvent } from '../core/outbox.ts'
import type { Tx } from '../core/transaction.ts'
import { activeAdmins } from '../permissions/index.ts'
import { STILL_ONLINE } from '../publishing/targets.ts'
import { addKnownMentions, type ContentMention, firstPerPerson, namedMentions } from './mentions.ts'

/**
 * Turns stored events into notifications: mentions in page content, changes for watchers, assigned people and failed
 * publishing. Reads the event table with its own cursor, so nothing is lost when the process stops; every step is
 * idempotent, because an event can be handled twice after a crash.
 */

export const EVENTS_JOB = 'notifications.events'
export const VERIFICATIONS_JOB = 'notifications.verifications'
export const CONSUMER = 'notifications'
/** People who edited a page this recently know about the change; watchers hear about others' changes only. */
const OWN_EDIT_MINUTES = 10

const actorOf = ({ userId, agent }: { userId: string | null; agent: boolean }) => ({ ...systemActor(), userId, agent })

const mentionKey = (pageId: string, blockId: string) => `mention:${pageId}:${blockId}`

/** Tells people about mentions in the content a page was created with. The service enqueues it with the page. */
export const NEW_PAGE_JOB = 'notifications.new-page'
export interface NewPageJob {
  pageId: string
  userId: string | null
  agent: boolean
  /** One per person. Null: the content was too long to look through it while the page was created. */
  mentions: ContentMention[] | null
}

export async function announceNewPage(ctx: AppContext, job: NewPageJob): Promise<void> {
  const { pageId } = job
  const page = await ctx.db.selectFrom('pages').select('id').where('id', '=', pageId).executeTakeFirst()
  if (!page) return
  const blocks = job.mentions ? null : await ctx.docs.blocks(pageId)
  await ctx.transaction(actorOf(job), async (tx) => {
    for (const { userId, blockId, text } of job.mentions ?? (await unknownMentions(tx, pageId, blocks)))
      await ctx.notifications.notify(tx, {
        kind: 'mention',
        userIds: [userId],
        pageId,
        blockId,
        excerpt: text,
        dedupeKey: mentionKey(pageId, blockId),
      })
  })
}

/** Remembers the mentions in the blocks and returns the first new one of each person. */
async function unknownMentions(tx: Tx, pageId: string, blocks: unknown): Promise<ContentMention[]> {
  const mentions = await namedMentions(tx.db, blocks)
  const added = await addKnownMentions(tx, pageId, mentions)
  const fresh = new Set(added.map((row) => `${row.block_id}:${row.user_id}`))
  return firstPerPerson(mentions.filter(({ blockId, userId }) => fresh.has(`${blockId}:${userId}`)))
}

/** Clocks of several instances and of the database differ a little. */
const CLOCK_MARGIN_MS = 5000

/**
 * Derives the notifications of all saves of one page in a batch: the current content covers them together. `changes`
 * are the stored events of these saves.
 */
async function contentChanged(ctx: AppContext, changes: readonly StoredEvent[], pageId: string): Promise<void> {
  const page = await ctx.db.selectFrom('pages').select('source_system').where('id', '=', pageId).executeTakeFirst()
  if (!page) return
  // An import writes content as the system: what it brings along is no news to anybody.
  const quiet = page.source_system !== null && changes.every((event) => event.actor_id === null)
  const mentions = await namedMentions(ctx.db, await ctx.docs.blocks(pageId))
  const { rows: recent } = await sql<{ user_id: string; agent: boolean; last_at: Date }>`
    select user_id, agent, last_at from page_pending_authors where page_id = ${pageId}::uuid
      and last_at > now() - make_interval(mins => ${OWN_EDIT_MINUTES}) order by last_at desc`.execute(ctx.db)
  // Everybody who wrote in these saves, the latest first. One save can hold the changes of several people, and only
  // the last of them is the actor of its event.
  const since = Math.min(...changes.map((event) => event.created_at.getTime())) - CLOCK_MARGIN_MS
  const authors = [
    ...changes.flatMap((event) => (event.actor_id ? [{ userId: event.actor_id, agent: event.agent }] : [])).reverse(),
    ...recent.filter((row) => row.last_at.getTime() >= since).map((row) => ({ userId: row.user_id, agent: row.agent })),
  ]

  await ctx.transaction(systemActor(), async (tx) => {
    const told = new Set<string>()
    const fresh = await addKnownMentions(tx, pageId, mentions)
    // Imports notify nobody, watchers included.
    if (quiet) return
    for (const row of fresh) {
      // Who wrote the mention is unknown if several people did. Only somebody who was alone has mentioned himself.
      const author = authors.find((one) => one.userId !== row.user_id)
      if (!author && authors.length > 0) continue
      const mention = mentions.find((m) => m.blockId === row.block_id && m.userId === row.user_id)!
      await ctx.notifications.notify(
        { ...tx, actor: actorOf(author ?? { userId: null, agent: false }) },
        {
          kind: 'mention',
          userIds: [row.user_id],
          pageId,
          blockId: row.block_id,
          excerpt: mention.text,
          dedupeKey: mentionKey(pageId, row.block_id),
        },
      )
      told.add(row.user_id)
    }
    const editors = new Set([...recent.map((row) => row.user_id), ...authors.map((one) => one.userId)])
    const watchers = await tx.db.selectFrom('watches').select('user_id').where('page_id', '=', pageId).execute()
    await ctx.notifications.notify(
      { ...tx, actor: actorOf(authors[0] ?? { userId: null, agent: false }) },
      {
        kind: 'page_changed',
        userIds: watchers.map((w) => w.user_id).filter((id) => !editors.has(id) && !told.has(id)),
        pageId,
      },
    )
  })
}

/** Person values as ids, whether the log keeps the list or the change. */
function personIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string')
  if (value && typeof value === 'object' && Array.isArray((value as { add?: unknown }).add))
    return personIds((value as { add: unknown[] }).add)
  return typeof value === 'string' ? [value] : []
}

const LOG_WINDOW_MS = 10 * 60_000

async function propertiesChanged(ctx: AppContext, event: StoredEvent): Promise<void> {
  const data = event.data as { pageId: string; databaseId: string; fields: string[] }
  const properties = await ctx.databases.properties(data.databaseId)
  const people = properties.filter((p) => p.type === 'person' && data.fields.includes(p.id)).map((p) => p.id)
  if (people.length === 0) return
  // People that an import (writing as the system) assigns hear nothing, like mentions in imported content.
  if (event.actor_id === null) {
    const page = await ctx.db
      .selectFrom('pages')
      .select('source_system')
      .where('id', '=', data.pageId)
      .executeTakeFirst()
    if (page?.source_system) return
  }
  // The log rows around this change. The database gives them their time and the application gives the event its time,
  // so a row can seem to be later than its event. Rows of other changes do no harm: each is announced only once.
  const logs = await ctx.db
    .selectFrom('property_log')
    .selectAll()
    .where('page_id', '=', data.pageId)
    .where('field', 'in', people)
    .where('at', '<', new Date(event.created_at.getTime() + LOG_WINDOW_MS))
    .where('at', '>', new Date(event.created_at.getTime() - LOG_WINDOW_MS))
    .execute()
  for (const log of logs) {
    const before = new Set(personIds(log.old_value))
    const added = personIds(log.new_value).filter((id) => !before.has(id))
    if (added.length === 0) continue
    await ctx.transaction(actorOf({ userId: log.actor_id, agent: log.agent }), (tx) =>
      ctx.notifications.notify(tx, {
        kind: 'assigned',
        userIds: added,
        pageId: data.pageId,
        excerpt: log.field_name,
        dedupeKey: `assigned:${log.id}`,
      }),
    )
  }
}

/**
 * Tells the administrators that publishing failed, or that a site is offline because its start page is gone. Once for
 * a row of such runs: the last run that published pages stands for the row. No page belongs to the notification, since
 * administrators may not see the start page and it may be in the trash.
 */
async function publishFinished(ctx: AppContext, event: StoredEvent): Promise<void> {
  const { siteId, runId } = event.data as { siteId: string; runId: string; succeeded: boolean }
  const run = await ctx.db
    .selectFrom('publish_runs')
    .innerJoin('publish_sites', 'publish_sites.id', 'publish_runs.site_id')
    .select(['publish_runs.status', 'publish_runs.error', 'publish_runs.pages', 'publish_runs.warnings'])
    .select(['publish_runs.created_at', 'publish_sites.name'])
    .where('publish_runs.id', '=', runId)
    .executeTakeFirst()
  if (!run || (run.status === 'succeeded' && run.pages > 0)) return
  const failed = run.status === 'failed'
  let before = ctx.db
    .selectFrom('publish_runs')
    .select('id')
    .where('site_id', '=', siteId)
    .where('status', '=', 'succeeded')
    .where('created_at', '<', run.created_at)
  // Emptying the site ends a row of failures, but not the other way round.
  if (!failed) before = before.where('pages', '>', 0)
  const last = await before.orderBy('created_at', 'desc').limit(1).executeTakeFirst()
  const kind = failed ? 'publish_failed' : 'publish_emptied'
  const reason = failed ? run.error : run.warnings[0]
  // A target that could not be reached before is one thing, pages that should be offline by now are another.
  const about = run.error?.includes(STILL_ONLINE) ? `${kind}:withdrawn` : kind
  await ctx.transaction(systemActor(), async (tx) =>
    ctx.notifications.notify(tx, {
      kind,
      userIds: await activeAdmins(tx.db),
      pageId: null,
      excerpt: reason ? `${run.name}: ${reason}` : run.name,
      dedupeKey: `${about}:${siteId}:${last?.id ?? 'first'}`,
    }),
  )
}

async function handle(ctx: AppContext, events: StoredEvent[]): Promise<void> {
  const changed = new Map<string, StoredEvent[]>()
  for (const event of events) {
    if (event.type === 'page.content_changed' && event.page_id)
      changed.set(event.page_id, [...(changed.get(event.page_id) ?? []), event])
    else if (event.type === 'properties.changed') await propertiesChanged(ctx, event)
    else if (event.type === 'publish.finished') await publishFinished(ctx, event)
  }
  for (const [pageId, changes] of changed) await contentChanged(ctx, changes, pageId)
}

export async function processEvents(ctx: AppContext): Promise<void> {
  await consumeAll(ctx, CONSUMER, (events) => handle(ctx, events))
}

/** Days before the expiry of a verification when the owner gets the first reminder. */
export const VERIFICATION_NOTICE_DAYS = 7

/**
 * Reminds owners of verifications in two stages, each once per expiry date: VERIFICATION_NOTICE_DAYS before the
 * expiry and at the expiry. `reminded_at` tells the stages apart: before the notice window it belongs to an earlier
 * expiry, before the expiry it was the early reminder. A run that comes only after the expiry sends the expiry stage
 * alone, because an early warning would be late.
 */
export async function remindVerifications(ctx: AppContext, now = new Date()): Promise<void> {
  const notice = sql<Date>`verifications.expires_at - make_interval(days => ${VERIFICATION_NOTICE_DAYS})`
  const due = await ctx.db
    .selectFrom('verifications')
    .innerJoin('pages', 'pages.id', 'verifications.page_id')
    .innerJoin('spaces', 'spaces.id', 'pages.space_id')
    .select([
      'verifications.page_id',
      'verifications.owner_id',
      'verifications.expires_at',
      'pages.title',
      sql<boolean>`verifications.expires_at <= ${now}`.as('expired'),
    ])
    .where('verifications.owner_id', 'is not', null)
    .where('verifications.expires_at', 'is not', null)
    .where('pages.deleted_at', 'is', null)
    .where('spaces.deleted_at', 'is', null)
    .where((eb) =>
      eb.or([
        eb.and([
          eb('verifications.expires_at', '<=', now),
          eb.or([
            eb('verifications.reminded_at', 'is', null),
            eb('verifications.reminded_at', '<', eb.ref('verifications.expires_at')),
          ]),
        ]),
        eb.and([
          eb('verifications.expires_at', '>', now),
          eb(notice, '<=', now),
          eb.or([eb('verifications.reminded_at', 'is', null), eb('verifications.reminded_at', '<', notice)]),
        ]),
      ]),
    )
    .execute()
  for (const row of due) {
    await ctx.transaction(systemActor(), async (tx) => {
      const stage = row.expired ? 'expired' : 'soon'
      await ctx.notifications.notify(tx, {
        kind: 'verification_due',
        userIds: [row.owner_id!],
        pageId: row.page_id,
        excerpt: row.title,
        dedupeKey: `verification:${row.page_id}:${row.expires_at!.getTime()}:${stage}`,
      })
      await tx.db.updateTable('verifications').set({ reminded_at: now }).where('page_id', '=', row.page_id).execute()
    })
  }
}
