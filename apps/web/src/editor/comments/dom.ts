import type { CommentThread } from '@twigpage/schema/api'
import { scrollToElement } from '../performance/scrollTo.ts'
import type { BrowserEditor } from '../schema.ts'

/** DOM lookups for threads: where their passage or block is, and what the person has selected. */

export const MARK_SELECTOR = '.bn-thread-mark'

export function markElements(root: ParentNode, threadId: string): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(`${MARK_SELECTOR}[data-bn-thread-id="${CSS.escape(threadId)}"]`)]
}

export function blockElement(root: ParentNode, blockId: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`.bn-block-outer[data-id="${CSS.escape(blockId)}"]`)
}

/** The element a thread belongs to: its first marked passage, else its block. Null for threads of the whole page. */
export function anchorElement(root: ParentNode, thread: Pick<CommentThread, 'id' | 'blockId'>): HTMLElement | null {
  const mark = markElements(root, thread.id)[0]
  if (mark) return mark
  if (!thread.blockId) return null
  const block = blockElement(root, thread.blockId)
  return block?.querySelector<HTMLElement>('.bn-block-content') ?? block
}

/** Thread ids of the marks around an element, innermost first. */
export function threadIdsAt(element: Element | null): string[] {
  const ids: string[] = []
  for (let node = element?.closest(MARK_SELECTOR); node; node = node.parentElement?.closest(MARK_SELECTOR) ?? null) {
    const id = node.getAttribute('data-bn-thread-id')
    if (id) ids.push(id)
  }
  return ids
}

/**
 * The selection as document positions. Read from the DOM, because in a read-only editor (role `comment`) ProseMirror
 * does not follow the selection the person makes with the mouse.
 */
export function selectedRange(editor: BrowserEditor): { from: number; to: number } | null {
  const root = editor.domElement
  const selection = window.getSelection()
  const view = editor.prosemirrorView
  if (root && selection && selection.rangeCount > 0 && !selection.isCollapsed) {
    const range = selection.getRangeAt(0)
    if (root.contains(range.startContainer) && root.contains(range.endContainer)) {
      try {
        const from = view.posAtDOM(range.startContainer, range.startOffset)
        const to = view.posAtDOM(range.endContainer, range.endOffset)
        return from < to ? { from, to } : { from: to, to: from }
      } catch {
        // Selections inside node views without a document position fall back to the editor's own selection.
      }
    }
  }
  const { from, to } = editor.prosemirrorState.selection
  return { from, to }
}

/** Screen rectangles of a document range, for showing a passage while its comment is written. */
export function rangeRects(editor: BrowserEditor, from: number, to: number): DOMRect[] {
  const view = editor.prosemirrorView
  try {
    const start = view.domAtPos(from)
    const end = view.domAtPos(to)
    const range = document.createRange()
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)
    return [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0)
  } catch {
    return []
  }
}

/** The right edge of the visible area around an element: the first clipping ancestor, else the window. */
export function visibleRight(element: Element): number {
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowX
    if (overflow !== 'visible') return node.getBoundingClientRect().right
  }
  return window.innerWidth
}

export function scrollToThread(root: ParentNode, thread: Pick<CommentThread, 'id' | 'blockId'>): void {
  const element = anchorElement(root, thread)
  if (element) scrollToElement(element)
}
