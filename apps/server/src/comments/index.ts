import {
  type Comment,
  Comment as CommentSchema,
  type CommentThread,
  CommentThread as CommentThreadSchema,
  CreateThread,
  Id,
  Ok,
  QueryBoolean,
  roleAtLeast,
  SaveComment,
} from '@twigpage/schema/api'
import { sql } from 'kysely'
import { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { badRequest, forbidden, notFound } from '../core/errors.ts'
import { newId } from '../core/ids.ts'
import type { Routes } from '../core/routes.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import { requirePage } from '../permissions/index.ts'
import { mentionedUsers, plainText } from './text.ts'

/**
 * Comment threads on pages, anchored to a block and optionally to a passage in it.
 *
 * The passage is marked in the document through `ctx.docs.markComment`. Resolving keeps the mark: the editor hides
 * marks of resolved threads, so reopening shows the passage again exactly as it was. The mark is removed only when the
 * thread is gone. If marking fails, the thread stays on its block without a quote, unless the request needs the passage.
 */

/** People who edited a page this recently hear about new threads on it. */
const RECENT_DAYS = 14
const MAX_REACTIONS = 20
const PICTOGRAPH = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u
const NOT_EMOJI = /[\p{L}\p{N}\p{P}\p{Sm}\s]/u
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })
/** One to three emoji, each a picture (with modifiers and joiners), and nothing that reads as text or markup. */
function isEmoji(value: string): boolean {
  const parts = [...graphemes.segment(value)]
  return parts.length <= 3 && !NOT_EMOJI.test(value) && parts.every((part) => PICTOGRAPH.test(part.segment))
}

const findThread = (db: Db, id: string) =>
  db.selectFrom('comment_threads').selectAll().where('id', '=', id).executeTakeFirst()
const findComment = (db: Db, id: string) =>
  db.selectFrom('comments').selectAll().where('id', '=', id).executeTakeFirst()

/**
 * The thread with its page, for a change. Changes to the comments of one page take turns on the lock of the page, and
 * the thread is read again under it: meanwhile somebody else may have resolved or deleted it.
 */
async function lockedThread(tx: Tx, threadId: string) {
  const found = await findThread(tx.db, threadId)
  if (!found) throw notFound('Thread')
  try {
    const access = await requirePage(tx.db, tx.actor, found.page_id, 'comment', { lock: true })
    const thread = await findThread(tx.db, threadId)
    if (!thread) throw notFound('Thread')
    return { thread, access }
  } catch (error) {
    if ((error as { code?: string }).code === 'not_found') throw notFound('Thread')
    throw error
  }
}

/** Like `lockedThread`, for a comment that is not deleted. */
async function lockedComment(tx: Tx, commentId: string) {
  const found = await findComment(tx.db, commentId)
  if (!found) throw notFound('Comment')
  try {
    const place = await lockedThread(tx, found.thread_id)
    const comment = await findComment(tx.db, commentId)
    if (!comment || comment.deleted_at) throw notFound('Comment')
    return { comment, ...place }
  } catch (error) {
    if ((error as { code?: string }).code === 'not_found') throw notFound('Comment')
    throw error
  }
}

async function loadThreads(
  ctx: AppContext,
  db: Db,
  filter: { pageId?: string; threadIds?: string[]; resolved?: boolean },
): Promise<CommentThread[]> {
  let query = db.selectFrom('comment_threads').selectAll().orderBy('created_at').orderBy('id')
  if (filter.pageId) query = query.where('page_id', '=', filter.pageId)
  if (filter.threadIds) query = query.where('id', 'in', filter.threadIds.length ? filter.threadIds : [newId()])
  if (filter.resolved !== undefined) query = query.where('resolved_at', filter.resolved ? 'is not' : 'is', null)
  const threads = await query.execute()
  if (threads.length === 0) return []
  const ids = threads.map((t) => t.id)
  const comments = await db
    .selectFrom('comments')
    .selectAll()
    .where('thread_id', 'in', ids)
    .orderBy('created_at')
    .orderBy('id')
    .execute()
  const reactions = comments.length
    ? await db
        .selectFrom('comment_reactions')
        .selectAll()
        .where(
          'comment_id',
          'in',
          comments.map((c) => c.id),
        )
        .orderBy('created_at')
        .execute()
    : []
  const refs = [
    ...comments.map((c) => ({ userId: c.author_id, agent: c.agent })),
    ...threads.map((t) => ({ userId: t.resolved_by, agent: false })),
  ]
  const authors = await ctx.users.authors(refs)
  const authorOf = new Map(comments.map((c, i) => [c.id, authors[i]!]))
  const resolverOf = new Map(threads.map((t, i) => [t.id, authors[comments.length + i]!.user]))
  const toComment = (c: (typeof comments)[number]): Comment => {
    const byEmoji = new Map<string, string[]>()
    for (const r of reactions)
      if (r.comment_id === c.id) byEmoji.set(r.emoji, [...(byEmoji.get(r.emoji) ?? []), r.user_id])
    return {
      id: c.id,
      threadId: c.thread_id,
      author: authorOf.get(c.id)!,
      body: c.deleted_at ? null : c.body,
      createdAt: c.created_at.toISOString(),
      editedAt: c.edited_at?.toISOString() ?? null,
      reactions: [...byEmoji].map(([emoji, userIds]) => ({ emoji, userIds })),
    }
  }
  return threads.map((t) => ({
    id: t.id,
    pageId: t.page_id,
    blockId: t.block_id,
    quote: t.quote,
    resolvedAt: t.resolved_at?.toISOString() ?? null,
    resolvedBy: t.resolved_at ? (resolverOf.get(t.id) ?? null) : null,
    createdAt: t.created_at.toISOString(),
    comments: comments.filter((c) => c.thread_id === t.id).map(toComment),
  }))
}

async function oneThread(ctx: AppContext, threadId: string): Promise<CommentThread> {
  const [thread] = await loadThreads(ctx, ctx.db, { threadIds: [threadId] })
  if (!thread) throw notFound('Thread')
  return thread
}

/** A thread on a page the actor cannot see looks like one that does not exist. */
async function visibleThread(ctx: AppContext, actor: Actor, threadId: string): Promise<CommentThread> {
  const thread = await oneThread(ctx, threadId)
  await requirePage(ctx.db, actor, thread.pageId, 'view').catch((error) => {
    throw (error as { code?: string }).code === 'not_found' ? notFound('Thread') : error
  })
  return thread
}

async function oneComment(ctx: AppContext, commentId: string): Promise<Comment> {
  const row = await ctx.db.selectFrom('comments').select('thread_id').where('id', '=', commentId).executeTakeFirst()
  const comment = row && (await oneThread(ctx, row.thread_id)).comments.find((c) => c.id === commentId)
  if (!comment) throw notFound('Comment')
  return comment
}

/** Watchers and people who edited the page recently. */
async function pageFollowers(db: Db, pageId: string): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    select user_id as id from watches where page_id = ${pageId}::uuid
    union select user_id from page_pending_authors
      where page_id = ${pageId}::uuid and last_at > now() - make_interval(days => ${RECENT_DAYS})
    union select (author->>'userId')::uuid from page_versions, jsonb_array_elements(authors) as author
      where page_id = ${pageId}::uuid and created_at > now() - make_interval(days => ${RECENT_DAYS})
        and author->>'userId' is not null`.execute(db)
  return rows.map((row) => row.id)
}

const commentKey = (commentId: string) => `comment:${commentId}`

/**
 * One notification per person and comment, the most specific kind: mentioned, then answered, then interested in the
 * page. The key makes a mention added by a later edit arrive, but nothing twice.
 */
async function notifyComment(
  ctx: AppContext,
  tx: Tx,
  input: {
    pageId: string
    threadId: string
    blockId: string | null
    commentId: string
    body: string
    isReply: boolean
  },
): Promise<void> {
  const excerpt = plainText(input.body)
  const base = { pageId: input.pageId, threadId: input.threadId, blockId: input.blockId, excerpt }
  const dedupeKey = commentKey(input.commentId)
  const mentioned = mentionedUsers(input.body)
  await ctx.notifications.notify(tx, { ...base, kind: 'mention', userIds: mentioned, dedupeKey })
  const others = input.isReply
    ? (
        await tx.db
          .selectFrom('comments')
          .select('author_id')
          .distinct()
          .where('thread_id', '=', input.threadId)
          .where('author_id', 'is not', null)
          .execute()
      ).map((row) => row.author_id!)
    : await pageFollowers(tx.db, input.pageId)
  const rest = others.filter((id) => !mentioned.includes(id))
  await ctx.notifications.notify(tx, { ...base, kind: input.isReply ? 'reply' : 'comment', userIds: rest, dedupeKey })
}

/** What a comment said must be gone for everybody once it is deleted, also from lists and from emails not yet sent. */
async function forgetNotifications(tx: Tx, threadId: string, commentId: string): Promise<void> {
  const told = await tx.db
    .deleteFrom('notifications')
    .where('thread_id', '=', threadId)
    .where('dedupe_key', '=', commentKey(commentId))
    .returning('user_id')
    .execute()
  if (told.length > 0) await tx.emit('notifications.changed', { userIds: [...new Set(told.map((row) => row.user_id))] })
}

async function createThread(ctx: AppContext, actor: Actor, pageId: string, input: z.output<typeof CreateThread>) {
  await requirePage(ctx.db, actor, pageId, 'comment')
  const threadId = newId()
  const commentId = newId()
  let quote: string | null = null
  if (input.blockId && input.passage) {
    try {
      quote = await ctx.docs.markComment(pageId, threadId, input.blockId, input.passage)
    } catch (error) {
      if (!input.passage.required)
        ctx.log.warn(
          { err: error, pageId, threadId },
          'Could not mark the commented passage; the thread stays on the block',
        )
      // Refused: a block that cannot hold the passage, such as an image, does not have it.
      else if ((error as { code?: string }).code !== 'bad_request') throw error
    }
    if (quote === null && input.passage.required)
      throw badRequest('The passage is not in this block.', { reason: 'passage', blockId: input.blockId })
  }
  try {
    await ctx.transaction(actor, async (tx) => {
      await requirePage(tx.db, actor, pageId, 'comment', { lock: true })
      await tx.db
        .insertInto('comment_threads')
        .values({ id: threadId, page_id: pageId, block_id: input.blockId, quote, created_by: actor.userId })
        .execute()
      await tx.db
        .insertInto('comments')
        .values({ id: commentId, thread_id: threadId, author_id: actor.userId, agent: actor.agent, body: input.body })
        .execute()
      await tx.emit('comment.created', { pageId, threadId, commentId })
      await notifyComment(ctx, tx, {
        pageId,
        threadId,
        blockId: input.blockId,
        commentId,
        body: input.body,
        isReply: false,
      })
    })
  } catch (error) {
    if (quote !== null) await unmark(ctx, pageId, threadId)
    throw error
  }
  return oneThread(ctx, threadId)
}

async function unmark(ctx: AppContext, pageId: string, threadId: string): Promise<void> {
  try {
    await ctx.docs.unmarkComment(pageId, threadId)
  } catch (error) {
    // The thread is gone either way; a mark without thread is shown as plain text by the editor.
    ctx.log.error({ err: error, pageId, threadId }, 'Could not remove the mark of a comment thread')
  }
}

const threadParams = z.object({ id: Id })
const reactionParams = z.object({ id: Id, emoji: z.string().min(1).max(40) })

export const routes: Routes = (api, ctx) => {
  api.get(
    '/pages/:id/threads',
    {
      schema: {
        params: threadParams,
        querystring: z.object({ resolved: QueryBoolean.optional() }),
        response: { 200: z.array(CommentThreadSchema) },
      },
    },
    async (request) => {
      await requirePage(ctx.db, request.actor, request.params.id, 'view')
      return loadThreads(ctx, ctx.db, { pageId: request.params.id, resolved: request.query.resolved })
    },
  )

  api.post(
    '/pages/:id/threads',
    { schema: { params: threadParams, body: CreateThread, response: { 201: CommentThreadSchema } } },
    async (request, reply) =>
      reply.status(201).send(await createThread(ctx, request.actor, request.params.id, request.body)),
  )

  api.get('/threads/:id', { schema: { params: threadParams, response: { 200: CommentThreadSchema } } }, (request) =>
    visibleThread(ctx, request.actor, request.params.id),
  )

  api.post(
    '/threads/:id/comments',
    { schema: { params: threadParams, body: SaveComment, response: { 201: CommentSchema } } },
    async (request, reply) => {
      const { actor } = request
      const commentId = newId()
      await ctx.transaction(actor, async (tx) => {
        const { thread } = await lockedThread(tx, request.params.id)
        await tx.db
          .insertInto('comments')
          .values({
            id: commentId,
            thread_id: thread.id,
            author_id: actor.userId,
            agent: actor.agent,
            body: request.body.body,
          })
          .execute()
        await tx.emit('comment.created', { pageId: thread.page_id, threadId: thread.id, commentId })
        await notifyComment(ctx, tx, {
          pageId: thread.page_id,
          threadId: thread.id,
          blockId: thread.block_id,
          commentId,
          body: request.body.body,
          isReply: true,
        })
      })
      return reply.status(201).send(await oneComment(ctx, commentId))
    },
  )

  api.patch(
    '/comments/:id',
    { schema: { params: threadParams, body: SaveComment, response: { 200: CommentSchema } } },
    async (request) => {
      const { actor } = request
      await ctx.transaction(actor, async (tx) => {
        const { comment, thread } = await lockedComment(tx, request.params.id)
        if (!actor.userId || comment.author_id !== actor.userId) throw forbidden('Only the author can edit a comment.')
        await tx.db
          .updateTable('comments')
          .set({ body: request.body.body, edited_at: new Date() })
          .where('id', '=', comment.id)
          .execute()
        await tx.emit('comment.updated', { pageId: thread.page_id, threadId: thread.id, commentId: comment.id })
        // Only mentions that are new reach anybody: the key is the same as at creation.
        await ctx.notifications.notify(tx, {
          kind: 'mention',
          userIds: mentionedUsers(request.body.body),
          pageId: thread.page_id,
          threadId: thread.id,
          blockId: thread.block_id,
          excerpt: plainText(request.body.body),
          dedupeKey: commentKey(comment.id),
        })
      })
      return oneComment(ctx, request.params.id)
    },
  )

  api.delete('/comments/:id', { schema: { params: threadParams, response: { 200: Ok } } }, async (request) => {
    const { actor } = request
    const removed = await ctx.transaction(actor, async (tx) => {
      const { comment, thread, access } = await lockedComment(tx, request.params.id)
      const own = actor.userId !== null && comment.author_id === actor.userId
      if (!own && !roleAtLeast(access.role, 'full'))
        throw forbidden('Only the author or somebody with full access can delete a comment.')
      await forgetNotifications(tx, thread.id, comment.id)
      const live = await tx.db
        .selectFrom('comments')
        .select(['id', 'created_at'])
        .where('thread_id', '=', thread.id)
        .where('deleted_at', 'is', null)
        .orderBy('created_at')
        .orderBy('id')
        .execute()
      const event = { pageId: thread.page_id, threadId: thread.id, commentId: comment.id }
      if (live.length <= 1) {
        // Nothing readable is left, so the thread goes as well.
        await tx.db.deleteFrom('comment_threads').where('id', '=', thread.id).execute()
        await tx.emit('comment.updated', event)
        return thread
      }
      const first = await tx.db
        .selectFrom('comments')
        .select('id')
        .where('thread_id', '=', thread.id)
        .orderBy('created_at')
        .orderBy('id')
        .executeTakeFirstOrThrow()
      if (first.id === comment.id) {
        // The first comment carries the thread: it stays as "deleted" while replies exist.
        await tx.db
          .updateTable('comments')
          .set({ body: null, deleted_at: new Date() })
          .where('id', '=', comment.id)
          .execute()
        await tx.db.deleteFrom('comment_reactions').where('comment_id', '=', comment.id).execute()
      } else {
        await tx.db.deleteFrom('comments').where('id', '=', comment.id).execute()
      }
      await tx.emit('comment.updated', event)
      return null
    })
    if (removed) await unmark(ctx, removed.page_id, removed.id)
    return { ok: true as const }
  })

  for (const [path, resolved] of [
    ['/threads/:id/resolve', true],
    ['/threads/:id/reopen', false],
  ] as const) {
    api.post(path, { schema: { params: threadParams, response: { 200: CommentThreadSchema } } }, async (request) => {
      const { actor } = request
      await ctx.transaction(actor, async (tx) => {
        const { thread } = await lockedThread(tx, request.params.id)
        if ((thread.resolved_at !== null) === resolved) return
        await tx.db
          .updateTable('comment_threads')
          .set(
            resolved
              ? { resolved_at: new Date(), resolved_by: actor.userId }
              : { resolved_at: null, resolved_by: null },
          )
          .where('id', '=', thread.id)
          .execute()
        await tx.emit('comment.resolved', { pageId: thread.page_id, threadId: thread.id, resolved })
      })
      return oneThread(ctx, request.params.id)
    })
  }

  api.put(
    '/comments/:id/reactions/:emoji',
    { schema: { params: reactionParams, response: { 200: CommentSchema } } },
    async (request) => {
      const { actor } = request
      const { emoji } = request.params
      if (!isEmoji(emoji)) throw badRequest('A reaction must be an emoji.')
      if (!actor.userId) throw forbidden()
      await ctx.transaction(actor, async (tx) => {
        const { comment, thread } = await lockedComment(tx, request.params.id)
        const kinds = await tx.db
          .selectFrom('comment_reactions')
          .select('emoji')
          .distinct()
          .where('comment_id', '=', comment.id)
          .execute()
        if (!kinds.some((k) => k.emoji === emoji) && kinds.length >= MAX_REACTIONS)
          throw badRequest(`A comment can have at most ${MAX_REACTIONS} different reactions.`)
        const added = await tx.db
          .insertInto('comment_reactions')
          .values({ comment_id: comment.id, user_id: actor.userId!, emoji })
          .onConflict((c) => c.doNothing())
          .executeTakeFirst()
        if (Number(added.numInsertedOrUpdatedRows ?? 0) > 0)
          await tx.emit('comment.updated', { pageId: thread.page_id, threadId: thread.id, commentId: comment.id })
      })
      return oneComment(ctx, request.params.id)
    },
  )

  api.delete(
    '/comments/:id/reactions/:emoji',
    { schema: { params: reactionParams, response: { 200: CommentSchema } } },
    async (request) => {
      const { actor } = request
      await ctx.transaction(actor, async (tx) => {
        const { comment, thread } = await lockedComment(tx, request.params.id)
        const removed = await tx.db
          .deleteFrom('comment_reactions')
          .where('comment_id', '=', comment.id)
          .where('user_id', '=', actor.userId ?? newId())
          .where('emoji', '=', request.params.emoji)
          .executeTakeFirst()
        if (Number(removed.numDeletedRows) > 0)
          await tx.emit('comment.updated', { pageId: thread.page_id, threadId: thread.id, commentId: comment.id })
      })
      return oneComment(ctx, request.params.id)
    },
  )
}
