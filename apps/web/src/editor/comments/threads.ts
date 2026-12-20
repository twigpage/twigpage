import type { Comment, CommentThread, UserRef } from '@twigpage/schema/api'

/**
 * Pure changes of the thread list, used for optimistic updates before the server answers. The server's answer or a
 * reload replaces them; on failure the list from before is put back.
 */

/** One empty list for "not loaded yet", so that hooks do not see a new list on every render. */
export const NO_THREADS: CommentThread[] = []

export type ThreadFilter = 'open' | 'resolved' | 'all'

export function filterThreads(threads: readonly CommentThread[], filter: ThreadFilter): CommentThread[] {
  if (filter === 'all') return [...threads]
  return threads.filter((thread) => (filter === 'open') === (thread.resolvedAt === null))
}

/** Threads in the order of their blocks on the page; page-level threads first, then by time. */
export function orderThreads(
  threads: readonly CommentThread[],
  blockOrder: ReadonlyMap<string, number>,
): CommentThread[] {
  const rank = (thread: CommentThread) =>
    thread.blockId === null ? -1 : (blockOrder.get(thread.blockId) ?? Number.MAX_SAFE_INTEGER)
  return [...threads].sort((a, b) => rank(a) - rank(b) || a.createdAt.localeCompare(b.createdAt))
}

const mapComments = (
  threads: readonly CommentThread[],
  commentId: string,
  change: (comment: Comment) => Comment,
): CommentThread[] =>
  threads.map((thread) =>
    thread.comments.some((comment) => comment.id === commentId)
      ? {
          ...thread,
          comments: thread.comments.map((comment) => (comment.id === commentId ? change(comment) : comment)),
        }
      : thread,
  )

export function toggleReaction(
  threads: readonly CommentThread[],
  commentId: string,
  emoji: string,
  userId: string,
  on: boolean,
): CommentThread[] {
  return mapComments(threads, commentId, (comment) => {
    const existing = comment.reactions.find((reaction) => reaction.emoji === emoji)
    let reactions = comment.reactions
    if (on && !existing) reactions = [...reactions, { emoji, userIds: [userId] }]
    else if (on && existing && !existing.userIds.includes(userId))
      reactions = reactions.map((r) => (r.emoji === emoji ? { ...r, userIds: [...r.userIds, userId] } : r))
    else if (!on && existing)
      reactions = reactions
        .map((r) => (r.emoji === emoji ? { ...r, userIds: r.userIds.filter((id) => id !== userId) } : r))
        .filter((r) => r.userIds.length > 0)
    return { ...comment, reactions }
  })
}

export const hasReacted = (comment: Comment, emoji: string, userId: string): boolean =>
  comment.reactions.some((reaction) => reaction.emoji === emoji && reaction.userIds.includes(userId))

export function addComment(threads: readonly CommentThread[], comment: Comment): CommentThread[] {
  return threads.map((thread) =>
    thread.id === comment.threadId
      ? { ...thread, comments: [...thread.comments.filter((c) => c.id !== comment.id), comment] }
      : thread,
  )
}

export const replaceComment = (threads: readonly CommentThread[], comment: Comment): CommentThread[] =>
  mapComments(threads, comment.id, () => comment)

export function editComment(threads: readonly CommentThread[], commentId: string, body: string, at: string) {
  return mapComments(threads, commentId, (comment) => ({ ...comment, body, editedAt: at }))
}

/**
 * Mirrors the server: the last readable comment takes the thread with it; a first comment with replies stays as
 * "deleted"; other comments disappear.
 */
export function removeComment(threads: readonly CommentThread[], commentId: string): CommentThread[] {
  const out: CommentThread[] = []
  for (const thread of threads) {
    const index = thread.comments.findIndex((comment) => comment.id === commentId)
    if (index < 0) {
      out.push(thread)
      continue
    }
    const live = thread.comments.filter((comment) => comment.body !== null)
    if (live.length <= 1) continue
    if (index === 0)
      out.push({
        ...thread,
        comments: thread.comments.map((c, i) => (i === 0 ? { ...c, body: null, reactions: [] } : c)),
      })
    else out.push({ ...thread, comments: thread.comments.filter((comment) => comment.id !== commentId) })
  }
  return out
}

/** Whether deleting this comment deletes the whole thread. */
export function deletesThread(thread: CommentThread, commentId: string): boolean {
  const live = thread.comments.filter((comment) => comment.body !== null)
  return live.length <= 1 && live.some((comment) => comment.id === commentId)
}

export function setResolved(
  threads: readonly CommentThread[],
  threadId: string,
  resolved: boolean,
  by: UserRef,
  at: string,
): CommentThread[] {
  return threads.map((thread) =>
    thread.id === threadId ? { ...thread, resolvedAt: resolved ? at : null, resolvedBy: resolved ? by : null } : thread,
  )
}

export const replaceThread = (threads: readonly CommentThread[], updated: CommentThread): CommentThread[] =>
  threads.some((thread) => thread.id === updated.id)
    ? threads.map((thread) => (thread.id === updated.id ? updated : thread))
    : [...threads, updated]

/** Names of everybody the page's threads mention as authors or resolvers, for reaction tooltips. */
export function knownPeople(threads: readonly CommentThread[], me: UserRef): Map<string, string> {
  const people = new Map<string, string>([[me.id, me.name]])
  for (const thread of threads) {
    if (thread.resolvedBy) people.set(thread.resolvedBy.id, thread.resolvedBy.name)
    for (const comment of thread.comments)
      if (comment.author.user) people.set(comment.author.user.id, comment.author.user.name)
  }
  return people
}
