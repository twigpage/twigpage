import { MantineProvider } from '@mantine/core'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { CommentThread } from '@twigpage/schema/api'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import '../../i18n/index.ts'
import { keys } from '../../api/queries.ts'
import { allUnsent, forgetUnsent } from '../../lib/unsent.ts'
import { type EditorEnv, EditorEnvContext } from '../context.tsx'
import { CommentsPanelImpl } from './CommentsPanel.tsx'
import { commentsStore } from './state.ts'

const load = vi.hoisted(() => vi.fn())
vi.mock('./api.ts', () => ({ commentsApi: { threads: load } }))

const me = { id: 'u1', name: 'Ada Admin', avatarUrl: null }
const thread = {
  id: 't1',
  pageId: 'p1',
  blockId: null,
  quote: null,
  resolvedAt: null,
  resolvedBy: null,
  createdAt: '2026-01-01T10:00:00.000Z',
  comments: [
    {
      id: 'c1',
      threadId: 't1',
      body: 'First comment',
      author: me,
      createdAt: '2026-01-01T10:00:00.000Z',
      editedAt: null,
      reactions: [],
    },
  ],
} as unknown as CommentThread

beforeAll(() => {
  window.matchMedia ??= (() => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia
  Element.prototype.scrollIntoView ??= () => {}
  globalThis.CSS ??= { escape: (value: string) => value } as unknown as typeof CSS
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

let client: QueryClient
beforeEach(() => {
  load.mockReset()
  editor = newEditor()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(() => {
  cleanup()
  forgetUnsent()
})

const newEditor = () =>
  ({ domElement: null, prosemirrorState: { doc: { descendants: () => {} } } }) as unknown as EditorEnv['editor']
let editor = newEditor()

function show() {
  const env = { pageId: 'p1', me, role: 'edit', canEdit: true, canComment: true, editor, openPanel: () => {} }
  render(
    <MantineProvider>
      <QueryClientProvider client={client}>
        <EditorEnvContext.Provider value={env as unknown as EditorEnv}>
          <CommentsPanelImpl />
        </EditorEnvContext.Provider>
      </QueryClientProvider>
    </MantineProvider>,
  )
}

/** Asks the server again and lets the screen take over the result, which happens a moment after the answer. */
const loadAgain = () =>
  act(async () => {
    await client.invalidateQueries({ queryKey: keys.comments('p1') })
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

describe('comments panel', () => {
  it('keeps a reply that is being written when loading the threads again fails', async () => {
    load.mockResolvedValueOnce([thread])
    show()
    await screen.findByTestId('comment-thread')
    act(() => commentsStore(editor).setState({ activeThreadId: 't1' }))
    const reply = (await screen.findByTestId('comment-reply-input')) as HTMLTextAreaElement
    fireEvent.change(reply, { target: { value: 'Half a sent' } })

    load.mockRejectedValue(new Error('the server is away'))
    await loadAgain()
    expect(client.getQueryState(keys.comments('p1'))?.status).toBe('error')
    expect((screen.getByTestId('comment-reply-input') as HTMLTextAreaElement).value).toBe('Half a sent')
    expect(screen.getByTestId('comment-reply-input')).toBe(reply)
  })

  it('says so when the threads cannot be loaded at all, and loads them on request', async () => {
    load.mockRejectedValueOnce(new Error('the server is away'))
    show()
    const retry = await screen.findByRole('button', { name: /retry|again/i })
    load.mockResolvedValueOnce([thread])
    fireEvent.click(retry)
    await screen.findByTestId('comment-thread')
  })

  it('shows a reply again that was being written when the panel and the page were closed', async () => {
    load.mockResolvedValue([thread])
    const write = async () => {
      show()
      await screen.findByTestId('comment-thread')
      act(() => commentsStore(editor).setState({ activeThreadId: 't1' }))
      return (await screen.findByTestId('comment-reply-input')) as HTMLTextAreaElement
    }
    fireEvent.change(await write(), { target: { value: 'Half a sent' } })
    cleanup()
    expect(allUnsent()).toMatchObject([{ kind: 'comment', pageId: 'p1', fate: 'kept' }])
    // Another editor, as after coming back from another page.
    editor = newEditor()
    const again = await write()
    expect(again.value).toBe('Half a sent')
    fireEvent.change(again, { target: { value: '' } })
    expect(allUnsent()).toEqual([])
  })
})
