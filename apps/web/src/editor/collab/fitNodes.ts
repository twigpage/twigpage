import { type HiddenPart, isHiddenPart, standIns } from '@twigpage/schema/editor'
import { Fragment, type Mark, type Node, type NodeType, type Schema } from 'prosemirror-model'
import type { ProsemirrorBinding } from 'y-prosemirror'
import * as Y from 'yjs'
import { newId } from '../../lib/ids.ts'

/**
 * Shows a block that the schema does not allow as well as possible, until the server's repair arrives.
 *
 * Two people who change the type of one block at the same moment leave it with two contents; two who nest below the
 * same block leave it with two groups (see `apps/server/src/docs/repair-blocks.ts`). A tab that was opened before an
 * update of the app does not know new block types or marks. y-prosemirror cannot build a node for any of these and
 * then deletes the element from the Yjs document, for everybody, with its text. Only the server repairs, so that only
 * one process decides. Until then:
 *
 * - y-prosemirror builds every node with `schema.node(name, attrs, children)`. On the editor's schema, when that fails,
 *   it returns the nearest valid node instead: the children that fit the node type's content expression in their order,
 *   and empty stand-ins for what is missing (`fillBefore`). So `[heading, list item, group, group]` shows the heading
 *   and the first group, and a block without content shows an empty paragraph and its group. An unknown node type
 *   becomes a hidden part; an unknown mark is left out.
 * - What is not shown is mapped to a `HiddenPart` in the binding: `writeBlock` leaves it alone when the person types,
 *   and y-prosemirror's position functions count its size as that of the stand-ins in its place, so the caret stays in
 *   the right block.
 */

/** What a fitted node left out, and the size of the stand-ins that the editor shows in place of each. */
const fittedNodes = new WeakMap<Node, Map<unknown, number>>()
const fittedSchemas = new WeakSet<Schema>()
/** What `schema.mark` gives for a mark the schema does not know; `schema.text` leaves it out. */
const UNKNOWN_MARK = Object.freeze({ unknown: true })

const hidden = (nodeSize: number): HiddenPart => ({ hidden: true, nodeSize })

/** Makes the editor's schema return the nearest valid node to y-prosemirror instead of failing. Once per schema. */
export function fitNodes(schema: Schema): void {
  if (fittedSchemas.has(schema)) return
  fittedSchemas.add(schema)
  const node = schema.node.bind(schema)
  schema.node = (type, attrs, content, marks) => {
    // y-prosemirror passes the children as a list; other callers get the usual errors.
    if (!Array.isArray(content)) return node(type, attrs, content, marks)
    const children = content as unknown[]
    if (!children.some(isHiddenPart))
      try {
        return node(type, attrs, content, marks)
      } catch {
        // Does not fit: below.
      }
    return fit(schema, type, attrs, children, marks) as Node
  }
  const mark = schema.mark.bind(schema)
  schema.mark = (type, attrs) =>
    typeof type === 'string' && !Object.hasOwn(schema.marks, type)
      ? (UNKNOWN_MARK as unknown as Mark)
      : mark(type, attrs)
  const text = schema.text.bind(schema)
  schema.text = (value, marks) =>
    text(
      value,
      marks?.filter((one) => (one as unknown) !== UNKNOWN_MARK),
    )
}

/** The nearest node that the schema allows; a hidden part if there is none, for example for an unknown type. */
export function fit(
  schema: Schema,
  name: string | NodeType,
  attrs: Node['attrs'] | null | undefined,
  children: readonly unknown[],
  marks?: readonly Mark[],
): Node | HiddenPart {
  const type = typeof name === 'string' ? schema.nodes[name] : name
  if (!type) return hidden(0)
  const left = new Map<unknown, number>()
  const kept: Node[] = []
  let match = type.contentMatch
  let lastLeft: unknown = null
  const standIn = (fill: Fragment) =>
    fill.forEach((one) => {
      const made = madeStandIn(one)
      kept.push(made)
      if (lastLeft !== null) left.set(lastLeft, left.get(lastLeft)! + made.nodeSize)
    })
  for (const child of children) {
    const leave = () => {
      left.set(child, 0)
      lastLeft = child
    }
    if (isHiddenPart(child)) {
      leave()
      continue
    }
    const node = withAllowedMarks(type, child as Node)
    let next = match.matchType(node.type)
    const before = next ? null : match.fillBefore(Fragment.from(node))
    if (before) {
      const filled = match.matchFragment(before)
      next = filled?.matchType(node.type) ?? null
      if (next) standIn(before)
    }
    if (!next) {
      leave()
      continue
    }
    kept.push(node)
    match = next
    lastLeft = null
  }
  const end = match.fillBefore(Fragment.empty, true)
  if (end) standIn(end)
  try {
    const result = type.createChecked(attrs, kept, marks)
    fittedNodes.set(result, left)
    return result
  } catch {
    return hidden(0)
  }
}

function withAllowedMarks(type: NodeType, node: Node): Node {
  if (node.marks.every((one) => type.allowsMarkType(one.type))) return node
  return node.mark(node.marks.filter((one) => type.allowsMarkType(one.type)))
}

/** An empty node in place of a missing part, with an id of its own, so that the editor does not write one for it. */
function madeStandIn(node: Node): Node {
  const content: Node[] = []
  node.forEach((child) => {
    content.push(madeStandIn(child))
  })
  const hasId = Object.hasOwn(node.type.spec.attrs ?? {}, 'id') && node.attrs['id'] == null
  const made = node.type.create(hasId ? { ...node.attrs, id: newId() } : node.attrs, content, node.marks)
  standIns.add(made)
  return made
}

/**
 * Notes in the binding's mapping which children of a fitted node are not shown, and returns the elements that have
 * such children (for `writeBlock`). y-prosemirror maps every element when it builds its node, children first.
 */
export function trackHidden(binding: ProsemirrorBinding): Set<Y.XmlElement> {
  const partial = new Set<Y.XmlElement>()
  const mapping = binding.mapping as Map<unknown, unknown>
  const set = mapping.set.bind(mapping)
  mapping.set = (type, value) => {
    set(type, value)
    if (!(type instanceof Y.XmlElement)) return mapping
    const left = fittedNodes.get(value as Node)
    if (left) {
      partial.add(type)
      for (const child of type.toArray()) {
        const known = mapping.get(child)
        if (left.has(known)) set(child, hidden(left.get(known)!))
      }
    } else if (partial.has(type) && !isStillPartial(type, value)) {
      partial.delete(type)
    }
    return mapping
  }
  const clear = mapping.clear.bind(mapping)
  mapping.clear = () => {
    partial.clear()
    clear()
  }
  return partial

  function isStillPartial(type: Y.XmlElement, value: unknown): boolean {
    if (type.toArray().some((child) => isHiddenPart(mapping.get(child)))) return true
    let hasStandIn = false
    ;(value as Node | undefined)?.forEach?.((child) => {
      hasStandIn ||= standIns.has(child)
    })
    return hasStandIn
  }
}

/** Forgets elements that are gone. */
export function forgetDeleted(partial: Set<Y.XmlElement>): void {
  for (const element of partial) if (element._item?.deleted) partial.delete(element)
}
