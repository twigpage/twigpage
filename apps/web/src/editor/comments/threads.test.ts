import type { Comment, CommentThread, UserRef } from '@twigpage/schema/api'
import { describe, expect, it } from 'vitest'
import { deletesThread, filterThreads, orderThreads, removeComment, setResolved, toggleReaction } from './threads.ts'

const me: UserRef = { id: 'u1', name: 'Alex Example', kind: 'person', avatarUrl: null }
const comment = (id: string, threadId: string, body: string | null = 'text'): Comment => ({
  id,
  threadId,
  author: { user: me, agent: false },
  body,
  createdAt: '2030-01-01T10:00:00.000Z',
  editedAt: null,
  reactions: [],
})
const thread = (id: string, blockId: string | null, comments: Comment[], resolved = false): CommentThread => ({
  id,
  pageId: 'p',
  blockId,
  quote: null,
  resolvedAt: resolved ? '2030-01-02T10:00:00.000Z' : null,
  resolvedBy: resolved ? me : null,
  createdAt: `2030-01-01T10:00:0${id.length}.000Z`,
  comments,
})

describe('thread list changes', () => {
  const threads = [
    thread('t1', 'b2', [comment('c1', 't1')]),
    thread('t2', 'b1', [comment('c2', 't2'), comment('c3', 't2')], true),
    thread('t3', null, [comment('c4', 't3')]),
  ]

  it('filters open and resolved threads', () => {
    expect(filterThreads(threads, 'open').map((t) => t.id)).toEqual(['t1', 't3'])
    expect(filterThreads(threads, 'resolved').map((t) => t.id)).toEqual(['t2'])
    expect(filterThreads(threads, 'all')).toHaveLength(3)
  })

  it('orders threads like the page, page threads first', () => {
    const order = new Map([
      ['b1', 0],
      ['b2', 1],
    ])
    expect(orderThreads(threads, order).map((t) => t.id)).toEqual(['t3', 't2', 't1'])
  })

  it('adds and removes own reactions', () => {
    const added = toggleReaction(threads, 'c1', '👍', 'u1', true)
    expect(added[0]!.comments[0]!.reactions).toEqual([{ emoji: '👍', userIds: ['u1'] }])
    const twice = toggleReaction(added, 'c1', '👍', 'u1', true)
    expect(twice[0]!.comments[0]!.reactions).toEqual([{ emoji: '👍', userIds: ['u1'] }])
    expect(toggleReaction(added, 'c1', '👍', 'u1', false)[0]!.comments[0]!.reactions).toEqual([])
  })

  it('deletes like the server: last comment takes the thread, a first comment with replies stays', () => {
    expect(removeComment(threads, 'c1').map((t) => t.id)).toEqual(['t2', 't3'])
    expect(removeComment(threads, 'c2')[1]!.comments.map((c) => c.body)).toEqual([null, 'text'])
    expect(removeComment(threads, 'c3')[1]!.comments.map((c) => c.id)).toEqual(['c2'])
    expect(deletesThread(threads[0]!, 'c1')).toBe(true)
    expect(deletesThread(threads[1]!, 'c3')).toBe(false)
  })

  it('resolves and reopens', () => {
    const resolved = setResolved(threads, 't1', true, me, '2030-01-03T00:00:00.000Z')
    expect(resolved[0]!.resolvedAt).toBe('2030-01-03T00:00:00.000Z')
    expect(setResolved(resolved, 't1', false, me, 'x')[0]!.resolvedBy).toBeNull()
  })
})
