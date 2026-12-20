import { QueryClient } from '@tanstack/react-query'
import type { CommentThread } from '@twigpage/schema/api'
import { describe, expect, it } from 'vitest'
import { keys } from '../../api/queries.ts'
import { runOptimistic } from './data.ts'

const thread = (id: string): CommentThread => ({
  id,
  pageId: 'p',
  blockId: null,
  quote: null,
  resolvedAt: null,
  resolvedBy: null,
  createdAt: '2030-01-01T00:00:00.000Z',
  comments: [],
})

function client(threads: CommentThread[]) {
  const c = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  c.setQueryData(keys.comments('p'), threads)
  return c
}

describe('optimistic comment changes', () => {
  it('shows the change at once and keeps the server answer', async () => {
    const c = client([thread('a')])
    let seenDuring: CommentThread[] | undefined
    const result = await runOptimistic(
      c,
      'p',
      (threads) => [...threads, thread('optimistic')],
      async () => {
        seenDuring = c.getQueryData(keys.comments('p'))
        return thread('b')
      },
      (threads, answer) => [...threads.filter((t) => t.id !== 'optimistic'), answer],
    )
    expect(seenDuring?.map((t) => t.id)).toEqual(['a', 'optimistic'])
    expect(result.id).toBe('b')
    expect(c.getQueryData<CommentThread[]>(keys.comments('p'))?.map((t) => t.id)).toEqual(['a', 'b'])
  })

  it('puts the old list back when the server refuses', async () => {
    const c = client([thread('a')])
    await expect(
      runOptimistic(
        c,
        'p',
        () => [],
        async () => {
          throw new Error('refused')
        },
      ),
    ).rejects.toThrow('refused')
    expect(c.getQueryData<CommentThread[]>(keys.comments('p'))?.map((t) => t.id)).toEqual(['a'])
  })
})
