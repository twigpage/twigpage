import { Fragment, type Node, Slice } from 'prosemirror-model'
import type { Transaction } from 'prosemirror-state'
import { ReplaceStep } from 'prosemirror-transform'

/** The part of a document that has to be exchanged to turn one version into another. */
interface Change {
  from: number
  to: number
  content: Fragment
}

/**
 * Adds one step to `tr` that turns its document into `target` and touches only what differs. Blocks that stay the same
 * keep their node objects, so ProseMirror keeps their DOM and every plugin can map its state instead of computing it
 * again. Returns false, with `tr` unchanged, if the result would not be exactly `target`; the caller then replaces
 * everything.
 */
export function replaceChangedPart(tr: Transaction, target: Fragment): boolean {
  const change = findChange(tr.doc.content, target, 0)
  if (!change) return true
  const step = new ReplaceStep(change.from, change.to, new Slice(change.content, 0, 0))
  const result = step.apply(tr.doc)
  if (!result.doc?.content.eq(target)) return false
  tr.step(step)
  return true
}

/** `start` is the document position in front of the first node of `before`. */
function findChange(before: Fragment, after: Fragment, start: number): Change | null {
  const shorter = Math.min(before.childCount, after.childCount)
  let left = 0
  let from = start
  while (left < shorter && same(before.child(left), after.child(left))) from += before.child(left++).nodeSize
  if (left === before.childCount && left === after.childCount) return null
  let right = 0
  let to = start + before.size
  while (right < shorter - left && same(lastBut(before, right), lastBut(after, right)))
    to -= lastBut(before, right++).nodeSize

  const removed = before.childCount - left - right
  const added = after.childCount - left - right
  if (removed === 1 && added === 1) {
    const inner = insideOneNode(before.child(left), after.child(left), from)
    if (inner) return inner
  }
  const content: Node[] = []
  for (let i = left; i < left + added; i++) content.push(after.child(i))
  return { from, to, content: Fragment.fromArray(content) }
}

const same = (a: Node, b: Node): boolean => a === b || a.eq(b)
const lastBut = (fragment: Fragment, index: number): Node => fragment.child(fragment.childCount - 1 - index)

/** Only the content of the node changed: look further inside, down to the characters of a text. */
function insideOneNode(before: Node, after: Node, position: number): Change | null {
  if (!before.sameMarkup(after)) return null
  if (before.isText) return insideText(before.text ?? '', after, position)
  if (before.isLeaf) return null
  return findChange(before.content, after.content, position + 1)
}

function insideText(before: string, node: Node, position: number): Change | null {
  const after = node.text ?? ''
  const shorter = Math.min(before.length, after.length)
  let left = 0
  while (left < shorter && before.charCodeAt(left) === after.charCodeAt(left)) left++
  let right = 0
  while (
    right < shorter - left &&
    before.charCodeAt(before.length - 1 - right) === after.charCodeAt(after.length - 1 - right)
  )
    right++
  const added = after.length - left - right
  return {
    from: position + left,
    to: position + before.length - right,
    content: added > 0 ? Fragment.from(node.cut(left, left + added)) : Fragment.empty,
  }
}
