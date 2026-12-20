import { createExtension, createStore, type ExtensionOptions } from '@blocknote/core'
import type { VersioningState } from '@blocknote/core/extensions'
import { type EditorState, Plugin, PluginKey } from 'prosemirror-state'
import { Decoration, DecorationSet } from 'prosemirror-view'
import { type BlockDiff, blockText, type DiffBlock, diffBlocks } from './diff.ts'

/**
 * Shows the comparison of two versions inside the editor. BlockNote's versioning looks up an extension with the key
 * `diffVersioning` and hands it the blocks of both versions after it has put the newer one into the editor. Instead of
 * BlockNote's own renderer (it needs Yjs 14 and extra marks in the schema) we mark the differences with ProseMirror
 * decorations: they change nothing in the document or its schema.
 */
export interface DiffLabels {
  removed: string
}

export interface DiffState {
  /** Counts of the comparison shown, or null when no comparison is shown. */
  summary: BlockDiff['summary'] | null
}

type PmNode = EditorState['doc']

const key = new PluginKey('twigpageVersionDiff')

export const VersionDiffExtension = createExtension(({ editor, options }: ExtensionOptions<{ labels: DiffLabels }>) => {
  const store = createStore<DiffState>({ summary: null })
  let diff: BlockDiff | null = null
  let cache = new WeakMap<PmNode, DecorationSet>()
  const view = () => editor.prosemirrorView

  const show = (next: BlockDiff | null) => {
    diff = next
    cache = new WeakMap()
    store.setState({ summary: next?.summary ?? null })
    const current = view()
    // An empty transaction makes the view ask for decorations again.
    if (current) current.dispatch(current.state.tr.setMeta(key, true).setMeta('addToHistory', false))
  }

  const plugin = new Plugin({
    key,
    props: {
      decorations(state) {
        if (!diff) return null
        let set = cache.get(state.doc)
        if (!set) {
          set = buildDecorations(state.doc, diff, options.labels)
          cache.set(state.doc, set)
        }
        return set
      },
    },
  })

  return {
    key: 'diffVersioning',
    store,
    prosemirrorPlugins: [plugin],
    /** Called by the versioning controller with the shown (newer) version and the one it is compared with. */
    renderDiff(snapshotBlocks: readonly DiffBlock[], baselineBlocks: readonly DiffBlock[]) {
      show(diffBlocks(baselineBlocks, snapshotBlocks))
    },
    mount() {
      const versioning = editor.getExtension('versioning') as
        | { store: { subscribe: (listener: (value: { currentVal: VersioningState }) => void) => () => void } }
        | undefined
      if (!versioning) return
      // The controller shows versions without calling us when no comparison is wanted; then the marks must go.
      const unsubscribe = versioning.store.subscribe(({ currentVal }) => {
        const comparing = currentVal.mode === 'versions' && !currentVal.pending && currentVal.compareTo !== undefined
        const loading = currentVal.mode === 'versions' && currentVal.pending !== undefined
        if (diff && (loading || !comparing)) show(null)
      })
      return () => {
        unsubscribe()
        diff = null
      }
    },
  } as const
})

/** Node, inline and widget decorations for one state of the document. */
export function buildDecorations(doc: PmNode, diff: BlockDiff, labels: DiffLabels): DecorationSet {
  const decorations: Decoration[] = []
  const removedAfter = new Map<string, BlockDiff['removed']>()
  const removedFirstIn = new Map<string | null, BlockDiff['removed']>()
  for (const removed of diff.removed) {
    if (removed.afterId) push(removedAfter, removed.afterId, removed)
    else push(removedFirstIn, removed.parentId, removed)
  }

  const topGroup = doc.firstChild
  if (topGroup) {
    for (const removed of removedFirstIn.get(null) ?? []) decorations.push(removedWidget(1, removed, labels))
  }

  doc.descendants((node, pos) => {
    if (node.type.name !== 'blockContainer') return true
    const id = String(node.attrs['id'] ?? '')
    const change = diff.changes.get(id)
    if (change) {
      // `data-user-ids` lets BlockNote's "scroll to the first change" find the block.
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, { class: `tp-diff-block tp-diff-${change}`, 'data-user-ids': '' }),
      )
    }
    const content = node.firstChild
    const words = diff.words.get(id)
    if (content && words && content.isTextblock) decorations.push(...wordDecorations(content, pos + 2, words, labels))
    const firstChildren = removedFirstIn.get(id)
    if (firstChildren) {
      const group = node.childCount > 1 ? node.child(1) : null
      // Into the start of the children, or right after the block's content when no child is left.
      const at = group ? pos + 1 + (content?.nodeSize ?? 0) + 1 : pos + 1 + (content?.nodeSize ?? 0)
      for (const removed of firstChildren) decorations.push(removedWidget(at, removed, labels))
    }
    for (const removed of removedAfter.get(id) ?? [])
      decorations.push(removedWidget(pos + node.nodeSize, removed, labels))
    return true
  })
  return DecorationSet.create(doc, decorations)
}

function wordDecorations(
  content: PmNode,
  start: number,
  words: BlockDiff['words'] extends Map<string, infer W> ? W : never,
  labels: DiffLabels,
): Decoration[] {
  const out: Decoration[] = []
  const length = content.content.size
  // Positions inside a text block count one per character and one per inline object, like `blockText`.
  if (words.filter((w) => w.kind !== 'removed').reduce((sum, w) => sum + w.text.length, 0) !== length) return out
  let offset = 0
  words.forEach((word, index) => {
    if (word.kind === 'same') offset += word.text.length
    else if (word.kind === 'added') {
      out.push(Decoration.inline(start + offset, start + offset + word.text.length, { class: 'tp-diff-added-text' }))
      offset += word.text.length
    } else {
      const span = () => {
        const element = document.createElement('del')
        element.className = 'tp-diff-removed-text'
        element.setAttribute('aria-label', labels.removed)
        element.textContent = word.text
        return element
      }
      out.push(Decoration.widget(start + offset, span, { side: -1, key: `removed-word-${index}-${word.text}` }))
    }
  })
  return out
}

function removedWidget(pos: number, removed: BlockDiff['removed'][number], labels: DiffLabels): Decoration {
  return Decoration.widget(
    pos,
    () => {
      const element = document.createElement('div')
      element.className = 'tp-diff-removed-block'
      element.setAttribute('contenteditable', 'false')
      element.setAttribute('data-user-ids', '')
      element.setAttribute('role', 'note')
      const label = document.createElement('span')
      label.className = 'tp-diff-removed-label'
      label.textContent = labels.removed
      const text = document.createElement('del')
      text.textContent = removed.text || blockText(removed.block.content) || removed.block.type
      element.append(label, text)
      return element
    },
    { side: -1, key: `removed-block-${removed.block.id}`, ignoreSelection: true },
  )
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}
