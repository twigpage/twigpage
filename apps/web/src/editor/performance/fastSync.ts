import { createExtension } from '@blocknote/core'
import { isHiddenPart, type WriteMeta, writeBlock } from '@twigpage/schema/editor'
import type { Node, ResolvedPos } from 'prosemirror-model'
import { type EditorState, NodeSelection, Plugin, TextSelection, type Transaction } from 'prosemirror-state'
import { getRelativeSelection, type ProsemirrorBinding, ySyncPluginKey } from 'y-prosemirror'
import * as Y from 'yjs'
import { fitNodes, forgetDeleted, trackHidden } from '../collab/fitNodes.ts'
import { CaretHandover, placeOf, type RelativeSelection, type RememberedSelection } from './caretHandover.ts'
import { positionIn } from './elements.ts'
import { replaceChangedPart } from './minimalChange.ts'
import { keepBlockSelected } from './selectedBlock.ts'

/**
 * Makes the connection between ProseMirror and Yjs cost as much as the change, not as much as the page.
 *
 * y-prosemirror compares the whole document with the Yjs document after every key, and replaces the whole document for
 * every change that arrives from others. On a page with 3,000 blocks that is most of the time per key, and the second
 * one also throws away what all other plugins know about the document.
 *
 * The extension adjusts the binding object that y-prosemirror creates; what happens to the data stays in
 * y-prosemirror's own functions, except that a moved block is recognised by its id (`writeBlock`), that letters typed
 * at the caret are written there (`writeAtCaret`), and that the caret stays in its block when others write the block
 * into new elements (`caretHandover.ts`). So what others type at the same time stays in its block and is not
 * mixed with the own words. If a later version renames what is adjusted here, editing still works, only slower;
 * the tests that count work per key then fail.
 *
 * A block that the schema does not allow is shown as well as possible until the server repairs it (`fitNodes.ts`):
 * what is not shown is never written, and the functions here skip it.
 */
export const fastSyncExtension = createExtension({
  key: 'twigpageFastSync',
  // The version history replaces the sync extension and puts it back. Plugin views are created again then, so the new
  // binding is adjusted as well. It has to happen before the sync plugin starts to listen.
  runsBefore: ['ySync'],
  prosemirrorPlugins: [
    new Plugin({
      view(view) {
        fitNodes(view.state.schema)
        const binding = bindingOf(view.state)
        if (binding) adjustBinding(binding)
        return {}
      },
    }),
  ],
})

export function bindingOf(state: EditorState): ProsemirrorBinding | null {
  const sync = ySyncPluginKey.getState(state) as { binding?: ProsemirrorBinding } | undefined
  return sync?.binding ?? null
}

const adjusted = new WeakSet<ProsemirrorBinding>()

export function adjustBinding(binding: ProsemirrorBinding): void {
  if (adjusted.has(binding)) return
  adjusted.add(binding)
  const partial = trackHidden(binding)
  const meta: WriteMeta = { mapping: binding.mapping as WriteMeta['mapping'], isOMark: binding.isOMark, partial }
  const handover = new CaretHandover(binding)
  /** The change from others that y-prosemirror is applying. */
  let applying: Y.Transaction | null = null

  binding.beforeAllTransactions = () => {
    const state = binding.prosemirrorView?.state as EditorState | undefined
    if (!state) return
    // A key press was not written to Yjs yet: `_prosemirrorChanged` sets the selection when it has done that.
    if (binding.mapping.has(binding.type) && binding.mapping.get(binding.type) !== state.doc) return
    // Each group of transactions starts without a selection, except after an undo: y-prosemirror's undo plugin sets the
    // selection from before the undone change when the undo has ended, and the next change of somebody else put the
    // caret back there.
    binding.beforeTransactionSelection = relativeSelection(binding, state, partial.size > 0)
  }

  const writeWhole = binding._prosemirrorChanged.bind(binding)
  binding._prosemirrorChanged = (doc) => {
    const change = deepestChange(binding, doc)
    if (change === 'none') return
    forgetDeleted(partial)
    // A caret that waits for letters to come back does not wait any more once the person wrote something. Plugins
    // also write after a change of others, without changing anything: that does not count.
    const clock = Y.getState(binding.doc.store, binding.doc.clientID)
    const wrote = (deleted: boolean) => {
      if (deleted || Y.getState(binding.doc.store, binding.doc.clientID) !== clock) handover.forget()
    }
    // Nothing is known about the document yet, or it changed at the top: y-prosemirror compares everything, unless
    // something is not shown, which only `writeBlock` leaves alone.
    if (change === null && (partial.size === 0 || !onlyGroupOf(binding.type, doc))) {
      writeWhole(doc)
      wrote(false)
      return
    }
    const { type, node } = change ?? { type: binding.type.get(0) as Y.XmlElement, node: doc.child(0) }
    binding.doc.transact((transaction) => {
      if (change === null) binding.mapping.set(binding.type, doc)
      writeAtCaret({ type, node }, binding.prosemirrorView.state)
      writeBlock(binding.doc, type, node, meta)
      binding.beforeTransactionSelection = relativeSelection(binding, binding.prosemirrorView.state, partial.size > 0)
      wrote(transaction.deleteSet.clients.size > 0)
    }, ySyncPluginKey)
  }

  // y-prosemirror starts every transaction that brings in changes from Yjs here, and then replaces the whole document.
  // The new nodes are made by then, and the selection is restored afterwards.
  Object.defineProperty(binding, '_tr', {
    configurable: true,
    get: () => {
      if (applying) handover.follow(applying)
      if (partial.size > 0) keepSelectionShown(binding)
      const { tr, selection } = binding.prosemirrorView.state
      const selected = selection instanceof NodeSelection ? selection : null
      return replacingOnlyChanges(tr.setMeta('addToHistory', false), selected)
    },
  })

  const renderAll = binding._forceRerender.bind(binding)
  binding._forceRerender = () => {
    renderAll()
    adoptDocument(binding)
  }
  const renderChanges = binding._observeFunction
  binding._observeFunction = (events: unknown, transaction: unknown) => {
    if (partial.size > 0) revealChanged(binding, partial, transaction as Y.Transaction)
    applying = transaction as Y.Transaction
    try {
      renderChanges(events, transaction)
    } finally {
      applying = null
    }
    adoptDocument(binding)
  }
}

/**
 * A caret in a part that is not shown any more (somebody else's change made its block one the schema does not allow)
 * has no place in the editor: ProseMirror keeps it where it was instead of y-prosemirror restoring it there.
 */
function keepSelectionShown(binding: ProsemirrorBinding): void {
  const selection = binding.beforeTransactionSelection as RelativeSelection | null
  if (!selection) return
  const isHiddenAt = (position: Y.RelativePosition | null) => {
    const absolute = position && Y.createAbsolutePositionFromRelativePosition(position, binding.doc)
    for (let type = absolute?.type ?? null; type && type !== binding.type; type = type.parent)
      if (isHidden(binding, type)) return true
    return false
  }
  // Then `restoreRelativeSelection` leaves the selection as ProseMirror mapped it.
  if (isHiddenAt(selection.anchor) || isHiddenAt(selection.head))
    binding.beforeTransactionSelection = null as unknown as RelativeSelection
}

/**
 * y-prosemirror makes nodes again only for elements that changed, and takes the others from its mapping. A part that
 * was hidden may fit now that the children around it changed, after the repair or another change, so it is made again
 * as well. The own changes are written by the binding and are not rendered again.
 */
function revealChanged(binding: ProsemirrorBinding, partial: Set<Y.XmlElement>, transaction: Y.Transaction): void {
  if (transaction.origin === ySyncPluginKey) return
  for (const element of partial) {
    if (!transaction.changed.has(element as unknown as Parameters<typeof transaction.changed.has>[0])) continue
    for (const child of element.toArray()) if (isHidden(binding, child)) binding.mapping.delete(child as never)
  }
}

/** Whether the page and the document have one group each, as always. */
const onlyGroupOf = (fragment: Y.XmlFragment, doc: Node): boolean =>
  fragment.length === 1 && doc.childCount === 1 && (fragment.get(0) as Y.XmlElement).nodeName === doc.child(0).type.name

function replacingOnlyChanges(tr: Transaction, selected: NodeSelection | null): Transaction {
  const replace = tr.replace.bind(tr)
  tr.replace = (from, to, slice) => {
    const whole = from === 0 && to === tr.doc.content.size && slice && slice.openStart === 0 && slice.openEnd === 0
    if (!whole || !replaceChangedPart(tr, slice.content)) replace(from, to, slice)
    if (selected) keepBlockSelected(tr, selected)
    return tr
  }
  return tr
}

/**
 * Writes letters typed or removed at the caret exactly there. y-prosemirror compares the text before and after: of two
 * equal letters next to each other it cannot tell which one is new. When two people write at the same place, a letter
 * then counted as the other person's, and their words got mixed.
 */
function writeAtCaret({ type, node }: Changed, { selection }: EditorState): void {
  if (!selection.empty || selection.$head.parent !== node || type.length !== 1) return
  const text = type.get(0) as unknown
  if (!(text instanceof Y.XmlText) || node.textContent.length !== node.content.size) return
  // `toString` of an XmlText writes the formatting as XML.
  const before = Y.Text.prototype.toString.call(text)
  const now = node.textContent
  const caret = selection.$head.parentOffset
  const added = now.length - before.length
  if (added > 0) {
    const from = caret - added
    if (from >= 0 && now.slice(0, from) + now.slice(caret) === before) text.insert(from, now.slice(from, caret))
  } else if (added < 0 && before.slice(0, caret) + before.slice(caret - added) === now) text.delete(caret, -added)
}

/**
 * The selection as Yjs knows it, so that it stays with its text when others change the document. y-prosemirror's
 * function passes every block before the selection; for a caret in a text the way there is known, so it can be
 * followed directly.
 *
 * A caret belongs to the letter before it: what others write at the same place comes after it. With y-prosemirror's
 * function it belongs to what follows, so two people at the end of one line pushed each other's caret along and their
 * letters got mixed.
 *
 * A selected block is found again by its id (`keepBlockSelected`). `hasHidden`: the page has parts that are not shown.
 * y-prosemirror's function does not know how to pass all of them and gives positions that do not exist, which Yjs
 * cannot look up. Without a position, the selection stays where ProseMirror keeps it.
 */
function relativeSelection(binding: ProsemirrorBinding, state: EditorState, hasHidden: boolean): RememberedSelection {
  const { selection } = state
  const nowhere = { type: selection.toJSON()['type'], anchor: null, head: null } as unknown as RememberedSelection
  if (selection instanceof NodeSelection) return nowhere
  if (!(selection instanceof TextSelection)) return hasHidden ? nowhere : getRelativeSelection(binding, state)
  const anchorElement = textElementAt(binding, selection.$anchor)
  const headElement = selection.empty ? anchorElement : textElementAt(binding, selection.$head)
  const position = (element: Y.XmlElement | null, $pos: ResolvedPos, side: -1 | 0) =>
    relativePosition(element, $pos, side) ??
    (hasHidden && element ? positionIn(element, $pos.parentOffset, side) : null)
  const anchor = position(anchorElement, selection.$anchor, selection.empty ? -1 : 0)
  const head = selection.empty ? anchor : position(headElement, selection.$head, 0)
  const other = () => (hasHidden ? nowhere : getRelativeSelection(binding, state))
  const remembered: RememberedSelection = anchor && head ? { type: 'text', anchor, head } : other()
  const anchorPlace = placeOf(selection.$anchor, anchorElement)
  const headPlace = selection.empty ? anchorPlace : placeOf(selection.$head, headElement)
  if (anchorPlace && headPlace) remembered.places = { anchor: anchorPlace, head: headPlace }
  return remembered
}

/** The Yjs element of the text that a position is in. */
function textElementAt(binding: ProsemirrorBinding, $pos: ResolvedPos): Y.XmlElement | null {
  let type: unknown = binding.type
  for (let depth = 0; depth < $pos.depth; depth++) {
    if (!(type instanceof Y.XmlFragment)) return null
    type = shownChild(binding, type, $pos.node(depth).childCount, $pos.index(depth))
  }
  return type instanceof Y.XmlElement ? type : null
}

function relativePosition(type: Y.XmlElement | null, $pos: ResolvedPos, side: -1 | 0): Y.RelativePosition | null {
  if (type?.length !== 1) return null
  const text = type.get(0) as unknown
  const fits = text instanceof Y.XmlText && text.length === $pos.parent.content.size
  return fits ? Y.createRelativePositionFromTypeIndex(text, $pos.parentOffset, side) : null
}

/** The child at an index of the node, among the children of an element that the editor shows. */
function shownChild(binding: ProsemirrorBinding, type: Y.XmlFragment, count: number, index: number): unknown {
  // Usually nothing is hidden; reading all children of a long page would cost more than the rest.
  const children = type.length === count ? null : type.toArray().filter((child) => !isHidden(binding, child))
  if (children && children.length !== count) return null
  const child = children ? children[index] : type.get(index)
  return isHidden(binding, child) ? null : child
}

const isHidden = (binding: ProsemirrorBinding, type: unknown): boolean =>
  isHiddenPart(binding.mapping.get(type as Y.AbstractType<unknown>))

interface Changed {
  type: Y.XmlElement
  node: Node
}

/**
 * Follows the one changed child from the top of the document down to the place where more than one thing changed (for
 * a key press: the paragraph). Everything beside the path is the same node object as at the last synchronisation, so
 * it needs no comparison. Returns null if the top level itself has to be compared.
 */
function deepestChange(binding: ProsemirrorBinding, doc: Node): Changed | 'none' | null {
  if (binding.mapping.get(binding.type) === doc) return 'none'
  const path: [Y.XmlFragment, Node][] = []
  let type: Y.XmlFragment = binding.type
  let node = doc
  for (;;) {
    const child = onlyChangedChild(binding, type, node)
    if (!child) break
    path.push([type, node])
    type = child.type
    node = child.node
    // Attributes are written by `updateYFragment`, so it must start at the first node with changed attributes.
    const known = binding.mapping.get(type)
    if (!known || Array.isArray(known) || !known.sameMarkup(node)) break
  }
  if (path.length === 0) return null
  for (const [passed, current] of path) binding.mapping.set(passed, current)
  return { type: type as Y.XmlElement, node }
}

function onlyChangedChild(binding: ProsemirrorBinding, type: Y.XmlFragment, node: Node): Changed | null {
  if (node.inlineContent) return null
  let found: Changed | null = null
  let index = 0
  for (const child of type.toArray()) {
    const known = binding.mapping.get(child)
    // Not shown, and never written.
    if (isHiddenPart(known)) continue
    if (index === node.childCount) return null
    const current = node.child(index++)
    if (known === current) continue
    if (found || !(child instanceof Y.XmlElement) || child.nodeName !== current.type.name) return null
    found = { type: child, node: current }
  }
  return index === node.childCount ? found : null
}

/**
 * Where the content stayed the same, ProseMirror holds the nodes it had before and not those y-prosemirror just made.
 * The binding recognises unchanged blocks by these objects, so it has to know the ones in the document.
 */
function adoptDocument(binding: ProsemirrorBinding): void {
  if (binding.prosemirrorView) adoptChildren(binding, binding.type, binding.prosemirrorView.state.doc)
}

/** Returns false if something differs: that part is not written to Yjs yet and must still be found as a change. */
function adoptChildren(binding: ProsemirrorBinding, type: Y.XmlFragment, node: Node): boolean {
  let complete = true
  let index = 0
  for (const child of type.toArray()) {
    if (isHidden(binding, child)) continue
    if (index === node.childCount) return false
    complete = child instanceof Y.XmlElement && adoptNode(binding, child, node.child(index++)) && complete
  }
  return complete && index === node.childCount
}

function adoptNode(binding: ProsemirrorBinding, type: Y.XmlElement, node: Node): boolean {
  const known = binding.mapping.get(type)
  if (known === node) return true
  if (!known || Array.isArray(known) || !known.sameMarkup(node)) return false
  const equal = node.inlineContent ? known.content.eq(node.content) : adoptChildren(binding, type, node)
  if (equal) binding.mapping.set(type, node)
  return equal
}
