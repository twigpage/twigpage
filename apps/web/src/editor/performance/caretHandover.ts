import { isHiddenPart } from '@twigpage/schema/editor'
import type { Node, ResolvedPos } from 'prosemirror-model'
import { type getRelativeSelection, type ProsemirrorBinding, ySyncPluginKey } from 'y-prosemirror'
import * as Y from 'yjs'
import { type AnyType, isBlock, isTextElement, OBJECT, parentOf, positionIn, writtenIn } from './elements.ts'
import { findLeftBehind, findMoved, type LeftBehind, type MovedText, takeAlong } from './movedText.ts'

/**
 * Keeps the caret in its block when somebody else writes the block into new Yjs elements.
 *
 * Changing the type of a block, or nesting, unnesting or moving it (or a block around it), deletes its Yjs elements and
 * writes the same text into new ones with the same block id. The caret is remembered as a position in the old text,
 * which has no place any more: y-prosemirror then put it at the start of whatever followed, and the rest of the
 * sentence landed in the next block. So the place of the caret is also remembered as block id, the way from the block's
 * content to the text, and the offset in that text. If the text is gone or not shown, the caret goes to the same offset
 * in the text that is the block now. Only the elements that the change wrote are searched, so this costs as much as the
 * change.
 *
 * If the block is gone, or its text was split, the text can be in another block now (`movedText.ts`).
 *
 * Letters that the other person had not seen yet were in the old text and are gone with it, until the server puts them
 * into the new one (`apps/server/src/docs/rescue.ts`). Until then the caret waits where they will come back, and moves
 * behind them when they come. Letters typed in the meantime come after them: the server writes as a Yjs client with a
 * lower number than any browser (`client-ids.ts` of the schema), and of two insertions at the same place Yjs puts the
 * one of the lower number first.
 */

/** Where a side of the selection is, in terms that survive new elements. */
export interface Place {
  /** Id of the block that holds the text. */
  block: string
  /** Indexes from the block's content down to the element of the text, for a table: row, cell, paragraph. */
  path: number[]
  /** Offset in the text. */
  offset: number
  /** The node of the text, and its Yjs element, when the place was taken. */
  node: Node
  element: Y.XmlElement
}

export type RelativeSelection = ReturnType<typeof getRelativeSelection>

/** The selection as y-prosemirror keeps it, with the places of both sides. */
export type RememberedSelection = RelativeSelection & { places?: { anchor: Place; head: Place } | undefined }

/** The place of a position in a text, if it is in a block. `element`: the Yjs element of the text. */
export function placeOf($pos: ResolvedPos, element: Y.XmlElement | null): Place | null {
  if (!element || !$pos.parent.inlineContent) return null
  for (let depth = $pos.depth - 1; depth > 0; depth--) {
    const node = $pos.node(depth)
    if (node.type.name !== 'blockContainer') continue
    const block = node.attrs['id']
    if (typeof block !== 'string') return null
    const path: number[] = []
    for (let at = depth + 1; at < $pos.depth; at++) path.push($pos.index(at))
    return { block, path, offset: $pos.parentOffset, node: $pos.parent, element }
  }
  return null
}

/** Letters of the person that the server is to bring back, and the caret that waits for them. */
interface Waiting {
  position: Y.RelativePosition
  letters: string
}

export class CaretHandover {
  readonly #binding: ProsemirrorBinding
  #waiting: Waiting | null = null
  /** The change takes own letters along into another line (`movedText.ts`). */
  #isTaking = false

  constructor(binding: ProsemirrorBinding) {
    this.#binding = binding
  }

  /** The person changed the document: what comes back now is not where the caret is. */
  forget(): void {
    this.#waiting = null
  }

  /**
   * Gives the remembered selection a place in the text of the same block, if a change from others took its text away.
   * Call after y-prosemirror made the nodes for the change, before it restores the selection.
   */
  follow(transaction: Y.Transaction): void {
    const binding = this.#binding
    const leftBehind = transaction.local ? [] : findLeftBehind(transaction)
    if (leftBehind.length > 0) this.#take(leftBehind)
    const selection = binding.beforeTransactionSelection as RememberedSelection | null
    // The person's own undo or redo.
    if (transaction.local && !this.#isTaking) this.#waiting = null
    if (selection?.type !== 'text' || !selection.anchor || !selection.head) return
    if (this.#waiting && !Y.compareRelativePositions(this.#waiting.position, selection.anchor)) this.#waiting = null
    // Own undo and redo put the selection where it was.
    const places = transaction.local ? undefined : selection.places
    const anchor = places && this.#handOver(transaction, places.anchor, selection.anchor)
    const head =
      places && (places.head === places.anchor ? anchor : this.#handOver(transaction, places.head, selection.head))
    if (places && (anchor || head)) {
      this.#waiting = null
      const isCaret = places.head === places.anchor
      const next = {
        ...selection,
        anchor: anchor?.position ?? selection.anchor,
        head: head?.position ?? selection.head,
      }
      if (isCaret && anchor?.letters) this.#waiting = { position: anchor.position, letters: anchor.letters }
      binding.beforeTransactionSelection = next
      return
    }
    if (this.#waiting && selection.anchor === selection.head) this.#welcome(transaction, selection)
  }

  /** The new place of one side of the selection, if its text is gone or not shown. */
  #handOver(transaction: Y.Transaction, place: Place, position: Y.RelativePosition): MovedText | null {
    const isLost = this.#isLost(place.element)
    const block = isLost ? this.#blockNow(transaction, place) : null
    const element = block && this.#textElement(block, place.path)
    if (!element) return block ? null : findMoved(transaction, place.element, position, isLost)
    const before = place.node.textBetween(0, place.node.content.size, undefined, OBJECT)
    const now = plainText(element)
    const { offset, letters } = mapOffset(before, now, place.offset)
    return { position: positionIn(element, offset, position.assoc), letters }
  }

  /** When this change is done: own letters follow the text that went into another line. */
  #take(leftBehind: readonly LeftBehind[]): void {
    const { doc } = this.#binding
    doc.once('afterAllTransactions', () => {
      this.#isTaking = true
      try {
        // As if the person had typed them there: one undo removes them.
        doc.transact(() => takeAlong(doc, leftBehind), ySyncPluginKey)
      } finally {
        this.#isTaking = false
      }
    })
  }

  /** Whether an element is deleted, or not shown, or in such an element. */
  #isLost(element: Y.XmlElement): boolean {
    const top = this.#binding.type as AnyType
    for (let type: AnyType | null = element; type && type !== top; type = parentOf(type))
      if (type._item?.deleted || this.#isHidden(type)) return true
    return false
  }

  #isHidden(type: unknown): boolean {
    return isHiddenPart(this.#binding.mapping.get(type as AnyType))
  }

  /** The block element with the id now: the one of the place if it is still there, or one that the change wrote. */
  #blockNow(transaction: Y.Transaction, place: Place): Y.XmlElement | null {
    let old: AnyType | null = place.element
    while (old && !isBlock(old)) old = parentOf(old)
    if (old && !this.#isLost(old as Y.XmlElement) && (old as Y.XmlElement).getAttribute('id') === place.block)
      return old as Y.XmlElement
    for (const struct of writtenIn(transaction)) {
      if (!(struct instanceof Y.Item) || struct.deleted || !(struct.content instanceof Y.ContentType)) continue
      const type = struct.content.type
      if (
        isBlock(type) &&
        (type as Y.XmlElement).getAttribute('id') === place.block &&
        !this.#isLost(type as Y.XmlElement)
      )
        return type as Y.XmlElement
    }
    return null
  }

  /** The element of the text in a block: its content that is shown, then the path. */
  #textElement(block: Y.XmlElement, path: readonly number[]): Y.XmlElement | null {
    const shown = (element: Y.XmlElement) =>
      element
        .toArray()
        .filter((child): child is Y.XmlElement => child instanceof Y.XmlElement && !this.#isHidden(child))
    let element = shown(block).find((child) => child.nodeName !== 'blockGroup') ?? null
    for (const index of path) element = element ? (shown(element)[index] ?? null) : null
    return element && isTextElement(element) ? element : null
  }

  /** Moves a waiting caret behind the letters of the person that the server just brought back, as far as they match. */
  #welcome(transaction: Y.Transaction, selection: RememberedSelection): void {
    const waiting = this.#waiting!
    const absolute = Y.createAbsolutePositionFromRelativePosition(waiting.position, transaction.doc)
    const text = absolute?.type
    if (!absolute || !(text instanceof Y.XmlText)) {
      this.#waiting = null
      return
    }
    const added = addedAt(transaction, text, absolute.index)
    if (added === '') return
    const count = commonStart(added, waiting.letters)
    // Words of somebody else at the same place, also if they begin with the same letters.
    if (count === 0 || (count < added.length && count < waiting.letters.length)) return
    const position = Y.createRelativePositionFromTypeIndex(text, absolute.index + count, waiting.position.assoc)
    const letters = waiting.letters.slice(count)
    this.#waiting = letters && count === added.length ? { position, letters } : null
    const next: RememberedSelection = { ...selection, anchor: position, head: position, places: undefined }
    this.#binding.beforeTransactionSelection = next
  }
}

/** The text of an element, one sign for each position of the editor. */
function plainText(element: Y.XmlElement): string {
  let text = ''
  for (const child of element.toArray()) {
    if (!(child instanceof Y.XmlText)) {
      text += OBJECT
      continue
    }
    for (let item = child._start; item; item = item.right) {
      if (item.deleted || !item.countable) continue
      text += item.content instanceof Y.ContentString ? item.content.str : OBJECT.repeat(item.length)
    }
  }
  return text
}

/**
 * Where an offset in one text is in another one: the same before what changed, and counted from the end after it. In
 * what changed, the caret goes to its start. `letters`: what changed before the caret, which may come back there.
 */
export function mapOffset(before: string, now: string, offset: number): { offset: number; letters: string } {
  const shorter = Math.min(before.length, now.length)
  let start = 0
  while (start < shorter && before[start] === now[start]) start++
  let end = 0
  while (end < shorter && before[before.length - 1 - end] === now[now.length - 1 - end]) end++
  // Only letters are missing, and they can be these or those, as in "he|llo hello" that became "hello". The ones right
  // before the caret are what the person just typed.
  const missing = before.length - now.length
  const typedFrom = offset - missing
  if (missing > 0 && typedFrom >= shorter - end && typedFrom <= start)
    return { offset: typedFrom, letters: before.slice(typedFrom, offset) }
  end = Math.min(end, shorter - start)
  if (offset <= start) return { offset: Math.min(offset, now.length), letters: '' }
  const changedEnd = before.length - end
  const letters = before.slice(start, Math.min(offset, changedEnd))
  if (offset >= changedEnd) return { offset: Math.max(start, offset + now.length - before.length), letters }
  return { offset: start, letters }
}

/** The letters that a transaction inserted right at an index of a text. */
function addedAt(transaction: Y.Transaction, text: Y.XmlText, index: number): string {
  let at = 0
  let added = ''
  for (let item = text._start; item; item = item.right) {
    if (item.deleted || !item.countable) continue
    if (at + item.length <= index) {
      at += item.length
      continue
    }
    const isNew = item.id.clock >= (transaction.beforeState.get(item.id.client) ?? 0)
    if (!isNew || at < index || !(item.content instanceof Y.ContentString)) break
    added += item.content.str
    at += item.length
  }
  return added
}

function commonStart(a: string, b: string): number {
  let count = 0
  while (count < a.length && count < b.length && a[count] === b[count]) count++
  return count
}
