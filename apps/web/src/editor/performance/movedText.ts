import * as Y from 'yjs'
import { isBlock, isTextElement, OBJECT, positionIn, writtenIn } from './elements.ts'

/**
 * Finds the text around a caret again when somebody else took it into another line: with Enter in the middle of the
 * line, with Backspace at its start, or by deleting from one line into the next.
 *
 * The line that was split keeps its element, and so do letters in it that the other person had not seen. They stay
 * behind there, and the caret with them: the rest of the sentence then went into the upper line. Only the browser of
 * the one who typed them knows for sure that they belong to the text that went away, because it learns of the split
 * after they were typed. So each browser takes its own letters along. The server cannot tell them from letters that
 * somebody wrote into the upper line later.
 *
 * When two lines are joined, the element of the second one is gone, and the server puts letters that come late for it
 * into the line where the text is now (`apps/server/src/docs/rescue.ts`).
 */

/** Own letters in a line that was split, and where they belong now. */
export interface LeftBehind {
  id: Y.ID
  length: number
  to: Y.RelativePosition
}

export interface MovedText {
  /** Where the caret is now. */
  position: Y.RelativePosition
  /** Letters of the person before the caret that are still to come there. */
  letters: string
}

/** What a change took away from a text. */
interface Removed {
  text: string
  /** Offset of the caret in it. */
  caret: number
  /** Own letters that are still there, after something that was taken away: the offset in it. */
  own: { id: Y.ID; letters: string; at: number }[]
  /** Those of them that are between what was taken away and the caret. */
  ownAtCaret: string
}

/** More lines than anybody joins or writes at once: then it was another kind of change. */
const MOST_TEXTS = 20

/** Where the text of a line that was split or joined with another one is now, if a change did that. */
export function findMoved(
  transaction: Y.Transaction,
  element: Y.XmlElement,
  caret: Y.RelativePosition,
  isGone: boolean,
): MovedText | null {
  if (isGone) return joined(transaction, removedFrom(transaction, element, caret), caret.assoc)
  const parts = split(transaction, element, caret)
  // At 0 the caret is in the half that stays.
  if (!parts || parts.removed.caret === 0) return null
  return { position: placeInNew(parts, parts.removed.caret, caret.assoc), letters: parts.removed.ownAtCaret }
}

/** Own letters that stayed behind in lines that a change split. Costs as much as the change. */
export function findLeftBehind(transaction: Y.Transaction): LeftBehind[] {
  const elements = new Set<Y.XmlElement>()
  for (const type of transaction.changed.keys() as Iterable<unknown>) {
    const element = type instanceof Y.XmlText ? type.parent : type
    if (element instanceof Y.XmlElement && !element._item?.deleted) elements.add(element)
  }
  return [...elements].flatMap((element) => {
    const parts = split(transaction, element, null)
    if (!parts) return []
    return parts.removed.own.map(({ id, letters, at }) => ({
      id,
      length: letters.length,
      to: placeInNew(parts, at, -1),
    }))
  })
}

/** A line that was split: what was taken away from it, and the element in the new block that has the end of that. */
interface Split {
  removed: Removed
  element: Y.XmlElement
  length: number
}

/** The new block comes right after the old one, unless another change put some blocks between them. */
const MOST_BETWEEN = 4

function split(transaction: Y.Transaction, element: Y.XmlElement, caret: Y.RelativePosition | null): Split | null {
  const block = element.parent
  if (!isBlock(block)) return null
  let removed: Removed | null = null
  let next: unknown = block
  for (let count = 0; count <= MOST_BETWEEN; count++) {
    next = (next as Y.XmlElement).nextSibling
    if (!(next instanceof Y.XmlElement)) return null
    const target = isBlock(next) && isNew(transaction, next._item!) ? next.get(0) : null
    if (!(target instanceof Y.XmlElement) || !isTextElement(target)) continue
    const now = newTextIn(transaction, target)
    if (now?.from !== 0) continue
    removed ??= removedFrom(transaction, element, caret)
    if (removed.text.endsWith(now.text)) return { removed, element: target, length: now.text.length }
  }
  return null
}

/** An offset in what was taken away as a place in the new block, which has the end of it. */
const placeInNew = ({ element, removed, length }: Split, offset: number, side: number): Y.RelativePosition =>
  positionIn(element, Math.max(0, offset - (removed.text.length - length)), side)

/** The line is gone, and the end of its text is in another one. Letters that nobody else had seen are missing there. */
function joined(transaction: Y.Transaction, { text, caret }: Removed, assoc: number): MovedText | null {
  if (text === '') return null
  const targets = new Set<Y.XmlElement>()
  for (const struct of writtenIn(transaction)) {
    if (!(struct instanceof Y.Item) || struct.deleted || !(struct.content instanceof Y.ContentString)) continue
    const target = (struct.parent as Y.XmlText).parent
    if (target instanceof Y.XmlElement) targets.add(target)
    if (targets.size > MOST_TEXTS) return null
  }
  const found: MovedText[] = []
  for (const target of targets) {
    const now = newTextIn(transaction, target)
    // If the line ends with the same letters as before, y-prosemirror kept those and wrote only what is before them.
    const toEnd = now && placeIn(textToEnd(target, now.from), text, caret)
    const place = toEnd ?? (now && placeIn(now.text, text, caret))
    if (!place) continue
    const position = positionIn(target, now!.from + place.offset, assoc)
    found.push({ position, letters: place.letters })
  }
  return found.length === 1 ? found[0]! : null
}

/** The place of an offset of the old text in what was written, which is its end, perhaps without the last letters. */
function placeIn(now: string, text: string, caret: number): { offset: number; letters: string } | null {
  if (text.endsWith(now)) return { offset: Math.max(0, caret - (text.length - now.length)), letters: '' }
  const after = text.slice(caret)
  if (!now.endsWith(after)) return null
  const head = now.slice(0, now.length - after.length)
  const at = head === '' ? -1 : text.slice(0, caret).lastIndexOf(head)
  return at === -1 ? null : { offset: head.length, letters: text.slice(at + head.length, caret) }
}

const isNew = ({ beforeState }: Y.Transaction, { id }: Y.Item): boolean => id.clock >= (beforeState.get(id.client) ?? 0)

/** The items of a text in order, also those that are gone; nodes between the letters are one item. */
function* itemsOf(element: Y.XmlElement): Generator<Y.Item> {
  for (let child = element._start; child; child = child.right) {
    if (!(child.content instanceof Y.ContentType && child.content.type instanceof Y.XmlText)) yield child
    else for (let item = child.content.type._start; item; item = item.right) yield item
  }
}

const signsOf = ({ content, length }: Y.Item): string =>
  content instanceof Y.ContentString ? content.str : OBJECT.repeat(length)

/** What a change wrote into a text, if it is in one piece, and where it starts. */
function newTextIn(transaction: Y.Transaction, element: Y.XmlElement): { text: string; from: number } | null {
  let [text, at, from] = ['', 0, 0]
  for (const item of itemsOf(element)) {
    if (item.deleted || !item.countable) continue
    if (isNew(transaction, item)) {
      if (text === '') from = at
      else if (from + text.length !== at) return null
      text += signsOf(item)
    }
    at += item.length
  }
  return text === '' ? null : { text, from }
}

function textToEnd(element: Y.XmlElement, from: number): string {
  let text = ''
  for (const item of itemsOf(element)) if (!item.deleted && item.countable) text += signsOf(item)
  return text.slice(from)
}

function removedFrom(transaction: Y.Transaction, element: Y.XmlElement, caret: Y.RelativePosition | null): Removed {
  const { doc, deleteSet } = transaction
  const removed: Removed = { text: '', caret: 0, own: [], ownAtCaret: '' }
  for (const item of itemsOf(element)) {
    const { id, content, deleted } = item
    const isTaken = deleted && !isNew(transaction, item) && Y.isDeleted(deleteSet, id)
    const at = removed.text.length
    const isOwn = !deleted && at > 0 && id.client === doc.clientID && content instanceof Y.ContentString
    if (isTaken) removed.text += signsOf(item)
    if (isOwn) removed.own.push({ id, letters: content.str, at })
    const offset = caret?.item?.client === id.client ? caret.item.clock - id.clock : -1
    if (!caret || offset < 0 || offset >= item.length) continue
    // The caret is after the letter it belongs to, or before it.
    const count = offset + (caret.assoc < 0 ? 1 : 0)
    removed.caret = isTaken ? at + count : at
    const before = removed.own.filter((own) => own.at === at).map(({ letters }) => letters)
    if (isOwn) before.push(before.pop()!.slice(0, count))
    if (!isTaken) removed.ownAtCaret = before.join('')
  }
  return removed
}

/** Writes own letters where the text around them is now. */
export function takeAlong(doc: Y.Doc, leftBehind: readonly LeftBehind[]): void {
  // The last ones first: several for one place then stay in order.
  for (const { id, length, to } of leftBehind.toReversed()) {
    const place = Y.createAbsolutePositionFromRelativePosition(to, doc)
    const item = Y.getItem(doc.store, id)
    if (!(place?.type instanceof Y.XmlText) || !(item instanceof Y.Item) || item.deleted) continue
    const { parent, content } = item
    if (!(parent instanceof Y.XmlText) || !(content instanceof Y.ContentString)) continue
    const from = id.clock - item.id.clock
    const letters = content.str.slice(from, from + length)
    let at = from
    for (let { left } = item; left; { left } = left) if (!left.deleted && left.countable) at += left.length
    parent.delete(at, letters.length)
    place.type.insert(place.index, letters)
  }
}
