import { createExtension } from '@blocknote/core'
import { Plugin } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import './longPage.css'

/**
 * On a long page the browser leaves out the inside of blocks that are far from the window (`content-visibility: auto`
 * in `longPage.css`). Otherwise every key makes it go through all elements of the page several times: for painting, for
 * layers, and to tell the operating system's input method what the text around the caret is.
 *
 * The browser itself decides what to show, so nothing can stay empty. It does so by putting every block into a box of
 * its own that cuts off what reaches over its edge, for example the name at somebody's cursor or a pop-up below a
 * diagram. Blocks near the window are therefore marked here and are not put into such a box.
 */
export const longPageExtension = createExtension({
  key: 'twigpageLongPage',
  prosemirrorPlugins: [
    new Plugin({
      view(view) {
        const page = new LongPage(view)
        return { update: () => page.contentChanged(), destroy: () => page.destroy() }
      },
    }),
  ],
})

/** Shorter pages are fast enough as they are. */
const MIN_BLOCKS = 100
const MARGIN_PX = 1500

const LONG = 'data-tp-long'
const NEAR = 'data-tp-near'
const MOUNTING = 'data-tp-mounting'

/** Editors that are complete. Their plugins start again when others are added, for example for the version history. */
const mounted = new WeakSet<Element>()

class LongPage {
  private readonly view: EditorView
  private near: Set<Element>
  private blocks = -1
  private frame = 0

  constructor(view: EditorView) {
    this.view = view
    this.near = new Set(view.dom.querySelectorAll(`[${NEAR}]`))
    if (mounted.has(view.dom)) this.contentChanged()
    else this.hideWhileMounting()
    document.addEventListener('scroll', this.schedule, { capture: true, passive: true })
    window.addEventListener('resize', this.schedule, { passive: true })
  }

  /**
   * The document arrives right after this. Until the view is complete the browser is asked for sizes and for the
   * selection several times, and each time it would lay out the whole page; hidden, it has nothing to do. Microtasks run
   * when the mounting is done and before anything is painted.
   */
  private hideWhileMounting(): void {
    const { dom } = this.view
    mounted.add(dom)
    dom.setAttribute(MOUNTING, '')
    dom.setAttribute(LONG, '')
    queueMicrotask(() => {
      this.contentChanged()
      dom.removeAttribute(MOUNTING)
    })
  }

  contentChanged(): void {
    const blocks = this.view.state.doc.firstChild?.childCount ?? 0
    if (blocks === this.blocks) return
    this.blocks = blocks
    this.view.dom.toggleAttribute(LONG, blocks >= MIN_BLOCKS)
    this.schedule()
  }

  destroy(): void {
    document.removeEventListener('scroll', this.schedule, { capture: true })
    window.removeEventListener('resize', this.schedule)
    window.cancelAnimationFrame(this.frame)
  }

  private readonly schedule = () => {
    if (this.blocks < MIN_BLOCKS || this.frame) return
    this.frame = window.requestAnimationFrame(() => {
      this.frame = 0
      this.markNear()
    })
  }

  private markNear(): void {
    const children = this.view.dom.firstElementChild?.children
    if (!children) return
    const bottom = window.innerHeight + MARGIN_PX
    const near = new Set<Element>()
    for (let i = firstBelow(children, -MARGIN_PX); i < children.length; i++) {
      const block = children[i]!
      if (block.getBoundingClientRect().top > bottom) break
      near.add(block)
    }
    for (const block of this.near) if (!near.has(block)) block.removeAttribute(NEAR)
    for (const block of near) if (!this.near.has(block)) block.setAttribute(NEAR, '')
    this.near = near
  }
}

/** Index of the first element that ends below `y`. The blocks are in order, so a few measurements are enough. */
function firstBelow(elements: HTMLCollection, y: number): number {
  let low = 0
  let high = elements.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (elements[middle]!.getBoundingClientRect().bottom < y) low = middle + 1
    else high = middle
  }
  return low
}
