import { notifications } from '@mantine/notifications'
import type { TFunction } from 'i18next'
import type { BrowserEditor } from '../schema.ts'
import { selectedRange } from './dom.ts'
import { type DraftTarget, draftPlace, hasDraft, moveToPage, setDraftPlace } from './drafts.ts'
import { blockIdAt, liveRange, passageFromRange, rangeOfPassage } from './passage.ts'
import type { CommentsStore, Draft } from './state.ts'

/**
 * Starts a comment on the selected passage. Without a usable selection (nothing selected, or a block without text)
 * the comment goes to the block the cursor is in.
 */
export function startPassageComment(editor: BrowserEditor, store: CommentsStore, t: TFunction): void {
  const range = selectedRange(editor)
  if (!range) return
  const doc = editor.prosemirrorState.doc
  const passage = range.from < range.to ? passageFromRange(doc, range.from, range.to) : null
  if (passage) {
    startDraft(store, { kind: 'passage', passage, range: liveRange(editor, range) }, t)
    // In a read-only editor the browser selection would keep the comment button on screen.
    if (!editor.isEditable) window.getSelection()?.removeAllRanges()
    return
  }
  const blockId = blockIdAt(doc, range.from)
  if (blockId) startBlockComment(store, blockId, t)
  else notifications.show({ message: t('editor.comments.selectText') })
}

export function startBlockComment(store: CommentsStore, blockId: string, t: TFunction): void {
  startDraft(store, { kind: 'block', blockId }, t)
}

/** There is one new comment at a time. What is typed in it is not given up for the next one. */
function startDraft(store: CommentsStore, draft: Draft, t: TFunction): void {
  const { pageId, draft: open } = store.getState()
  if (open && hasDraft(pageId, 'place')) {
    store.setState({ activeThreadId: null })
    document.querySelector<HTMLElement>('.tp-comment-draft-place textarea')?.focus()
    notifications.show({ id: 'finish-comment', message: t('editor.comments.finishFirst') })
    return
  }
  setDraftPlace(pageId, draft)
  store.setState({ draft, activeThreadId: null })
}

/** The block that a comment falls back to when its passage is gone; null if the block is gone as well. */
function blockOf(editor: BrowserEditor, target: DraftTarget): Draft | null {
  const blockId = target.kind === 'passage' ? target.passage.blockId : target.kind === 'block' ? target.blockId : null
  return blockId && editor.getBlock(blockId) ? { kind: 'block', blockId } : null
}

/**
 * Shows the new comment that was being written when the page was left, at its place in the text as it is now. If the
 * place is gone, the text moves into the field for the whole page. Says whether it did.
 */
export function restoreDraft(editor: BrowserEditor, store: CommentsStore): boolean {
  const { pageId } = store.getState()
  const place = draftPlace(pageId)
  if (!place) return false
  const range = place.kind === 'passage' ? rangeOfPassage(editor.prosemirrorState.doc, place.passage) : null
  if (place.kind === 'passage' && range) store.setState({ draft: { ...place, range: liveRange(editor, range) } })
  else return putBeside(editor, store, place)
  return false
}

/** The same when the place disappears while somebody is writing: the comment must stay on the screen. */
export function keepDraftVisible(editor: BrowserEditor, store: CommentsStore): boolean {
  const { draft } = store.getState()
  if (!draft || draft.kind === 'page' || (draft.kind === 'passage' && draft.range())) return false
  if (draft.kind === 'block' && editor.getBlock(draft.blockId)) return false
  return putBeside(editor, store, draft)
}

function putBeside(editor: BrowserEditor, store: CommentsStore, target: DraftTarget): boolean {
  const draft = blockOf(editor, target)
  store.setState({ draft })
  const { pageId } = store.getState()
  if (draft) {
    setDraftPlace(pageId, draft)
    return false
  }
  const moved = hasDraft(pageId, 'place')
  moveToPage(pageId, 'place')
  return moved
}
