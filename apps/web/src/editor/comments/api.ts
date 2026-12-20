import { Comment, CommentThread, type CreateThread } from '@twigpage/schema/api'
import { z } from 'zod'
import { request, requestVoid } from '../../api/client.ts'

const p = encodeURIComponent

/** The comment routes of the server (`apps/server/src/comments`). */
export const commentsApi = {
  threads: (pageId: string, signal?: AbortSignal) =>
    request('GET', `/pages/${p(pageId)}/threads`, z.array(CommentThread), { signal }),
  createThread: (pageId: string, body: CreateThread) =>
    request('POST', `/pages/${p(pageId)}/threads`, CommentThread, { body }),
  reply: (threadId: string, body: string) =>
    request('POST', `/threads/${p(threadId)}/comments`, Comment, { body: { body } }),
  edit: (commentId: string, body: string) => request('PATCH', `/comments/${p(commentId)}`, Comment, { body: { body } }),
  /** Deleting the only comment of a thread deletes the thread. */
  remove: (commentId: string) => requestVoid('DELETE', `/comments/${p(commentId)}`),
  resolve: (threadId: string) => request('POST', `/threads/${p(threadId)}/resolve`, CommentThread),
  reopen: (threadId: string) => request('POST', `/threads/${p(threadId)}/reopen`, CommentThread),
  react: (commentId: string, emoji: string) =>
    request('PUT', `/comments/${p(commentId)}/reactions/${p(emoji)}`, Comment),
  unreact: (commentId: string, emoji: string) =>
    request('DELETE', `/comments/${p(commentId)}/reactions/${p(emoji)}`, Comment),
}
