import { createExtension } from '@blocknote/core'
import type { Node } from 'prosemirror-model'
import { Plugin, PluginKey, type Transaction } from 'prosemirror-state'
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view'
import { readOwnCaret } from '../../collab/ownCaret.ts'
import { highlight, prepareLanguage } from './highlighter.ts'

/**
 * Colours for code blocks. Only blocks near the window have them: the code block's view asks for colours when it comes
 * near and gives them back when it is far away. While typing, only the block that changed is read again; all other
 * colours move along with the text. (BlockNote's own extension builds the colours of all blocks anew for every key.)
 */
const key = new PluginKey<DecorationSet>('twigpageCodeColours')

interface Request {
  position: number
  colours: boolean
}

/** Highlighting longer code takes longer than a key press may take, so it waits for a pause in typing. */
const MAX_LENGTH_WHILE_TYPING = 4000

export const codeColoursExtension = createExtension({
  key: 'twigpageCodeColours',
  prosemirrorPlugins: [
    new Plugin<DecorationSet>({
      key,
      state: { init: () => DecorationSet.empty, apply: applyTransaction },
      props: { decorations: (state) => key.getState(state) },
      view: (view) => {
        // Paper shows the whole page, so it gets all colours.
        const all = (printing: boolean) => () => {
          for (const block of blocksOf(view.dom)) block.print(printing)
          send(view)
        }
        const before = all(true)
        const after = all(false)
        window.addEventListener('beforeprint', before)
        window.addEventListener('afterprint', after)
        return {
          destroy: () => {
            window.removeEventListener('beforeprint', before)
            window.removeEventListener('afterprint', after)
          },
        }
      },
    }),
  ],
})

function applyTransaction(tr: Transaction, before: DecorationSet): DecorationSet {
  let colours = tr.docChanged ? before.map(tr.mapping, tr.doc) : before
  if (tr.docChanged)
    for (const [node, position] of changedCodeBlocks(tr))
      if (node.content.size <= MAX_LENGTH_WHILE_TYPING && isColoured(colours, node, position))
        colours = withColours(colours, tr.doc, node, position)
  for (const { position, colours: wanted } of (tr.getMeta(key) as Request[] | undefined) ?? []) {
    const node = tr.doc.nodeAt(position)
    if (node?.type.name !== 'codeBlock') continue
    colours = wanted ? withColours(colours, tr.doc, node, position) : withoutColours(colours, node, position)
  }
  return colours
}

/** The block itself has a decoration of this kind as long as its code is coloured. */
const BLOCK = { codeBlock: true }

const isColoured = (colours: DecorationSet, node: Node, position: number): boolean =>
  colours.find(position, position + node.nodeSize, (spec) => spec['codeBlock'] === true).length > 0

const withoutColours = (colours: DecorationSet, node: Node, position: number): DecorationSet =>
  colours.remove(colours.find(position, position + node.nodeSize))

function withColours(colours: DecorationSet, doc: Node, node: Node, position: number): DecorationSet {
  const found = highlight(node.textContent, String(node.attrs['language'] ?? ''))
  if (!found) return colours
  const start = position + 1
  return withoutColours(colours, node, position).add(doc, [
    Decoration.node(position, position + node.nodeSize, found.style ? { style: found.style } : {}, BLOCK),
    ...found.tokens.map(({ from, to, style }) =>
      Decoration.inline(start + from, start + to, { class: 'shiki', style }),
    ),
  ])
}

function changedCodeBlocks(tr: Transaction): [Node, number][] {
  const found = new Map<number, Node>()
  tr.mapping.maps.forEach((map, index) => {
    const after = tr.mapping.slice(index + 1)
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      const from = after.map(newStart, -1)
      const to = after.map(newEnd, 1)
      tr.doc.nodesBetween(Math.max(0, from), Math.min(tr.doc.content.size, to), (node, position) => {
        if (node.type.name === 'codeBlock') found.set(position, node)
        return !node.isTextblock
      })
    })
  })
  return [...found].map(([position, node]) => [node, position])
}

/** Blocks whose colours have to change, by the root element of their editor. */
const waiting = new WeakMap<Element, Map<CodeColours, boolean>>()
const blocks = new WeakMap<Element, Set<CodeColours>>()

function blocksOf(root: Element): Set<CodeColours> {
  const known = blocks.get(root)
  if (known) return known
  const created = new Set<CodeColours>()
  blocks.set(root, created)
  return created
}

/** Collects the requests of one frame: scrolling brings several blocks near at the same time. */
function ask(view: EditorView, block: CodeColours, colours: boolean): void {
  const requests = waiting.get(view.dom)
  if (requests) {
    requests.set(block, colours)
    return
  }
  waiting.set(view.dom, new Map([[block, colours]]))
  window.requestAnimationFrame(() => send(view))
}

function send(view: EditorView): void {
  const requests = waiting.get(view.dom)
  waiting.delete(view.dom)
  if (!requests || view.isDestroyed) return
  readOwnCaret()
  const found: Request[] = []
  for (const [block, colours] of requests) {
    const position = block.getPos()
    if (position !== undefined) found.push({ position, colours })
  }
  if (found.length > 0) view.dispatch(view.state.tr.setMeta(key, found).setMeta('addToHistory', false))
}

/** Loads the languages of all code on the page, so that `beforeprint` can colour it at once. */
export async function prepareCodeColours(root: Element): Promise<void> {
  await Promise.all([...blocksOf(root)].map((block) => block.prepare()))
}

/** Colours of one code block, controlled by its view. */
export class CodeColours {
  readonly getPos: () => number | undefined
  private readonly view: EditorView
  private language: string
  private near = false
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(view: EditorView, getPos: () => number | undefined, language: string) {
    this.view = view
    this.getPos = getPos
    this.language = language
    blocksOf(view.dom).add(this)
  }

  show(near: boolean): void {
    if (near === this.near) return
    this.near = near
    if (near) void this.load()
    else ask(this.view, this, false)
  }

  print(printing: boolean): void {
    if (!this.near) ask(this.view, this, printing)
  }

  prepare(): Promise<boolean> {
    return prepareLanguage(this.language)
  }

  setLanguage(language: string): void {
    if (language === this.language) return
    this.language = language
    ask(this.view, this, false)
    if (this.near) void this.load()
  }

  /** The code changed. Long code gets its new colours after a pause; until then the old ones move with the text. */
  codeChanged(length: number): void {
    clearTimeout(this.timer)
    if (this.near && length > MAX_LENGTH_WHILE_TYPING) this.timer = setTimeout(() => ask(this.view, this, true), 300)
  }

  destroy(): void {
    this.near = false
    clearTimeout(this.timer)
    blocksOf(this.view.dom).delete(this)
  }

  private async load(): Promise<void> {
    const { language } = this
    if ((await prepareLanguage(language)) && this.near && language === this.language) ask(this.view, this, true)
  }
}
