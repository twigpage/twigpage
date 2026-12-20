import { createStore, type StoreApi, useStore } from 'zustand'
import type { BrowserEditor } from '../schema.ts'
import { type DraftTarget, hasDraft } from './drafts.ts'
import type { LiveRange } from './passage.ts'
import type { ThreadFilter } from './threads.ts'

/**
 * A comment being written that has no thread yet. `range` says where its passage is now, because the text goes on
 * changing while somebody writes.
 */
export type Draft =
  (Extract<DraftTarget, { kind: 'passage' }> & { range: LiveRange }) | Exclude<DraftTarget, { kind: 'passage' }>

export interface CommentsState {
  activeThreadId: string | null
  hoverThreadId: string | null
  draft: Draft | null
  filter: ThreadFilter
  /** Set when the comment UI is mounted; actions do nothing before. */
  ready: boolean
  /** The page of the editor, once the comment UI is mounted. */
  pageId: string
}

export type CommentsStore = StoreApi<CommentsState>

const stores = new WeakMap<BrowserEditor, CommentsStore>()

/** One store per editor, so that a new page starts with nothing selected and nothing half-written. */
export function commentsStore(editor: BrowserEditor): CommentsStore {
  let store = stores.get(editor)
  if (!store) {
    store = createStore<CommentsState>(() => ({
      activeThreadId: null,
      hoverThreadId: null,
      draft: null,
      filter: 'open',
      ready: false,
      pageId: '',
    }))
    stores.set(editor, store)
  }
  return store
}

export function useCommentsState<T>(editor: BrowserEditor, select: (state: CommentsState) => T): T {
  return useStore(commentsStore(editor), select)
}

/**
 * Selects a thread, or none with `null`. The composer for a new comment closes with it, unless something is typed in
 * it: only "Cancel" throws that away.
 */
export function selectThread(store: CommentsStore, threadId: string | null): void {
  store.setState(({ draft, pageId }) => ({
    activeThreadId: threadId,
    draft: hasDraft(pageId, 'place') ? draft : null,
  }))
}
