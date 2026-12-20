import type { BlockNoteEditor, BlockSchema, InlineContentSchema, StyleSchema } from '@blocknote/core'

export interface Heading {
  id: string
  level: number
  text: string
}

interface NodeLike {
  type: { name: string }
  attrs: Record<string, unknown>
  textContent: string
  isTextblock: boolean
  descendants(callback: (node: NodeLike) => boolean | undefined): void
}

/**
 * Headings of a document, read straight from the ProseMirror tree. Text blocks are not entered, so a page with
 * thousands of paragraphs costs one visit per block.
 */
export function extractHeadings(doc: NodeLike): Heading[] {
  const headings: Heading[] = []
  let containerId: string | null = null
  doc.descendants((node) => {
    if (node.type.name === 'blockContainer') {
      containerId = typeof node.attrs['id'] === 'string' ? node.attrs['id'] : null
      return true
    }
    if (node.type.name === 'heading' && containerId) {
      const text = node.textContent.trim()
      if (text) headings.push({ id: containerId, level: Number(node.attrs['level']) || 1, text })
      return false
    }
    return !node.isTextblock
  })
  return headings
}

/** Indent levels for display: the smallest heading level on the page starts at 0, gaps are closed. */
export function indentLevels(headings: readonly Heading[]): number[] {
  const levels = [...new Set(headings.map((heading) => heading.level))].sort((a, b) => a - b)
  return headings.map((heading) => levels.indexOf(heading.level))
}

const sameHeadings = (a: readonly Heading[], b: readonly Heading[]) =>
  a.length === b.length && a.every((h, i) => h.id === b[i]!.id && h.level === b[i]!.level && h.text === b[i]!.text)

interface Store {
  headings: Heading[]
  listeners: Set<() => void>
  stop: () => void
}
const stores = new WeakMap<object, Store>()
export const HEADINGS_DELAY_MS = 300

/**
 * One shared, delayed list of headings per editor. Typing in a long page must not walk the document on every key, so
 * the list is rebuilt at most once per pause and only if the document actually changed.
 */
export function headingsStore<B extends BlockSchema, I extends InlineContentSchema, S extends StyleSchema>(
  editor: BlockNoteEditor<B, I, S>,
): {
  get: () => Heading[]
  subscribe: (listener: () => void) => () => void
} {
  let store = stores.get(editor)
  if (!store) {
    const created: Store = { headings: [], listeners: new Set(), stop: () => {} }
    let lastDoc: unknown = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      timer = undefined
      const doc = editor.prosemirrorState.doc
      if (doc === lastDoc) return
      lastDoc = doc
      const next = extractHeadings(doc as unknown as NodeLike)
      if (sameHeadings(next, created.headings)) return
      created.headings = next
      for (const listener of created.listeners) listener()
    }
    const unsubscribe = editor.onChange(() => {
      if (timer === undefined) timer = setTimeout(refresh, HEADINGS_DELAY_MS)
    })
    created.stop = () => {
      unsubscribe()
      clearTimeout(timer)
    }
    refresh()
    store = created
    stores.set(editor, store)
  }
  const current = store
  return {
    get: () => current.headings,
    subscribe(listener) {
      current.listeners.add(listener)
      return () => {
        current.listeners.delete(listener)
        if (current.listeners.size === 0) {
          current.stop()
          stores.delete(editor)
        }
      }
    },
  }
}
