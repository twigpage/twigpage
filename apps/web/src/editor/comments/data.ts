import type { QueryClient } from '@tanstack/react-query'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { CommentThread, UserRef } from '@twigpage/schema/api'
import { useMemo } from 'react'
import { keys } from '../../api/queries.ts'
import { commentsApi } from './api.ts'
import * as change from './threads.ts'

export function useThreads(pageId: string) {
  return useQuery({
    queryKey: keys.comments(pageId),
    queryFn: ({ signal }) => commentsApi.threads(pageId, signal),
    // Live events say when threads change; a reload in between brings nothing new.
    staleTime: 60_000,
  })
}

/**
 * Applies a change to the cached thread list at once, sends the request, and puts the old list back if the server
 * refuses. Afterwards the list and the page (its count of open threads) are loaded again.
 */
export async function runOptimistic<T>(
  client: QueryClient,
  pageId: string,
  optimistic: ((threads: CommentThread[]) => CommentThread[]) | null,
  send: () => Promise<T>,
  confirmed?: (threads: CommentThread[], result: T) => CommentThread[],
): Promise<T> {
  const key = keys.comments(pageId)
  await client.cancelQueries({ queryKey: key })
  const before = client.getQueryData<CommentThread[]>(key)
  if (before && optimistic) client.setQueryData<CommentThread[]>(key, optimistic(before))
  try {
    const result = await send()
    if (confirmed)
      client.setQueryData<CommentThread[]>(key, (current) => (current ? confirmed(current, result) : current))
    return result
  } catch (error) {
    if (before) client.setQueryData<CommentThread[]>(key, before)
    throw error
  } finally {
    void client.invalidateQueries({ queryKey: key })
    void client.invalidateQueries({ queryKey: keys.page(pageId), exact: true })
  }
}

/** All changes of threads and comments on one page, each optimistic where the result is predictable. */
export function useThreadActions(pageId: string, me: UserRef) {
  const client = useQueryClient()
  return useMemo(() => {
    const now = () => new Date().toISOString()
    return {
      create: (input: Parameters<typeof commentsApi.createThread>[1]) =>
        runOptimistic(client, pageId, null, () => commentsApi.createThread(pageId, input), change.replaceThread),
      reply: (threadId: string, body: string) =>
        runOptimistic(client, pageId, null, () => commentsApi.reply(threadId, body), change.addComment),
      edit: (commentId: string, body: string) =>
        runOptimistic(
          client,
          pageId,
          (threads) => change.editComment(threads, commentId, body, now()),
          () => commentsApi.edit(commentId, body),
          change.replaceComment,
        ),
      remove: (commentId: string) =>
        runOptimistic(
          client,
          pageId,
          (threads) => change.removeComment(threads, commentId),
          () => commentsApi.remove(commentId),
        ),
      setResolved: (threadId: string, resolved: boolean) =>
        runOptimistic(
          client,
          pageId,
          (threads) => change.setResolved(threads, threadId, resolved, me, now()),
          () => (resolved ? commentsApi.resolve(threadId) : commentsApi.reopen(threadId)),
          change.replaceThread,
        ),
      react: (commentId: string, emoji: string, on: boolean) =>
        runOptimistic(
          client,
          pageId,
          (threads) => change.toggleReaction(threads, commentId, emoji, me.id, on),
          () => (on ? commentsApi.react(commentId, emoji) : commentsApi.unreact(commentId, emoji)),
          change.replaceComment,
        ),
    }
  }, [client, pageId, me])
}

export type ThreadActions = ReturnType<typeof useThreadActions>
