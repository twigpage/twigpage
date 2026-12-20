import { useEffect } from 'react'
import { scrollToElement } from '../performance/scrollTo.ts'
import type { BrowserEditor } from '../schema.ts'

const BLOCK_HASH = /^#([A-Za-z0-9_-]{1,100})$/

export function blockIdFromHash(hash: string): string | null {
  return BLOCK_HASH.exec(hash)?.[1] ?? null
}

/** Scrolls to a block and highlights it for a moment. Returns false if the block is not on the page. */
export function revealBlock(editor: BrowserEditor, blockId: string): boolean {
  const root = editor.domElement
  if (!root) return false
  const element = root.querySelector<HTMLElement>(`.bn-block-outer[data-id="${CSS.escape(blockId)}"]`)
  if (!element) return false
  scrollToElement(element)
  element.classList.remove('tp-block-highlight')
  // Restart the animation when the same block is revealed twice.
  void element.offsetWidth
  element.classList.add('tp-block-highlight')
  window.setTimeout(() => element.classList.remove('tp-block-highlight'), 2600)
  return true
}

/** Links to blocks (`#<block id>`) scroll to the block once the document is there, and again when the hash changes. */
export function useBlockLinks(editor: BrowserEditor, synced: boolean): void {
  useEffect(() => {
    if (!synced) return
    const reveal = () => {
      const id = blockIdFromHash(window.location.hash)
      if (id) revealBlock(editor, id)
    }
    // The node views render in the next frame after the first sync.
    const frame = window.requestAnimationFrame(reveal)
    window.addEventListener('hashchange', reveal)
    return () => {
      window.cancelAnimationFrame(frame)
      window.removeEventListener('hashchange', reveal)
    }
  }, [editor, synced])
}
