import { sql } from 'kysely'
import type { AppContext } from '../core/context.ts'
import { isUuid, newId } from '../core/ids.ts'
import type { NotificationService, NotifyInput } from '../core/services.ts'
import type { Tx } from '../core/transaction.ts'
import { usersWithAccess } from '../permissions/index.ts'
import { addKnownMentions, addMentionsOf, contentMentions, firstPerPerson, namedMentions } from './mentions.ts'
import { NEW_PAGE_JOB, type NewPageJob } from './producers.ts'

const EXCERPT = 300
const clip = (text: string) => ([...text].length > EXCERPT ? `${[...text].slice(0, EXCERPT - 1).join('')}…` : text)

/** Recipients that remain: not the actor, active, and allowed to see the page (which must not be in the trash). */
async function recipients(tx: Tx, input: NotifyInput): Promise<string[]> {
  const ids = [...new Set(input.userIds)].filter((id) => id !== tx.actor.userId && isUuid(id))
  if (ids.length === 0) return []
  if (input.pageId) {
    const page = await tx.db
      .selectFrom('pages')
      .select(['access_root', 'deleted_at'])
      .where('id', '=', input.pageId)
      .executeTakeFirst()
    if (!page || page.deleted_at) return []
    return [...(await usersWithAccess(tx.db, page.access_root, ids))]
  }
  const rows = await tx.db
    .selectFrom('users')
    .select('id')
    .where('id', 'in', ids)
    .where('disabled_at', 'is', null)
    .execute()
  return rows.map((row) => row.id)
}

export function createNotificationService(ctx: AppContext): NotificationService {
  return {
    async rememberMentions(tx, pageId, blocks) {
      await addKnownMentions(tx, pageId, contentMentions(blocks))
    },
    async rememberMentionsOf(tx, pages) {
      await addMentionsOf(
        tx,
        pages.flatMap(({ pageId, blocks }) => contentMentions(blocks).map((mention) => ({ pageId, ...mention }))),
      )
    },
    async announceMentions(tx, pageId, blocks) {
      const { userId, agent } = tx.actor
      let mentions: NewPageJob['mentions'] = null
      if (blocks) {
        const all = await namedMentions(tx.db, blocks)
        await addKnownMentions(tx, pageId, all)
        mentions = firstPerPerson(all)
          .filter((mention) => mention.userId !== userId)
          .map((mention) => ({ ...mention, text: clip(mention.text) }))
        if (mentions.length === 0) return
      }
      // As a job, because creating a page holds the lock of the tree.
      await ctx.jobs.enqueue(NEW_PAGE_JOB, { pageId, userId, agent, mentions } satisfies NewPageJob, { tx })
    },
    async notify(tx, input) {
      const users = await recipients(tx, input)
      if (users.length === 0) return
      const actor = { actor_id: tx.actor.userId, agent: tx.actor.agent }
      const excerpt = clip(input.excerpt ?? '')
      let fresh = users
      if (input.kind === 'page_changed' && input.pageId) {
        // At most one unread change notice per page and person: a newer change refreshes the existing one.
        await sql`select pg_advisory_xact_lock(hashtext(${`notify:page_changed:${input.pageId}`}))`.execute(tx.db)
        const refreshed = await tx.db
          .updateTable('notifications')
          .set({ created_at: new Date(), excerpt, ...actor })
          .where('kind', '=', 'page_changed')
          .where('page_id', '=', input.pageId)
          .where('user_id', 'in', users)
          .where('read_at', 'is', null)
          .returning('user_id')
          .execute()
        const done = new Set(refreshed.map((row) => row.user_id))
        fresh = users.filter((id) => !done.has(id))
      }
      const inserted = fresh.length
        ? await tx.db
            .insertInto('notifications')
            .values(
              fresh.map((user_id) => ({
                id: newId(),
                user_id,
                kind: input.kind,
                page_id: input.pageId,
                thread_id: input.threadId ?? null,
                block_id: input.blockId ?? null,
                excerpt,
                dedupe_key: input.dedupeKey ?? null,
                ...actor,
              })),
            )
            .onConflict((c) => c.columns(['user_id', 'dedupe_key']).doNothing())
            .returning('user_id')
            .execute()
        : []
      const created = inserted.map((row) => row.user_id)
      const told = [...new Set([...users.filter((id) => !fresh.includes(id)), ...created])]
      // After the commit the mail module queues an email for those with something new.
      if (told.length > 0) await tx.emit('notifications.changed', { userIds: told, created })
    },
  }
}
