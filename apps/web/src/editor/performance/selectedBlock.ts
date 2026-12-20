import type { Node, ResolvedPos } from 'prosemirror-model'
import { NodeSelection, Selection, type Transaction } from 'prosemirror-state'

/**
 * Keeps a block without text (an image, a divider, an embedded database) selected when others change the page.
 *
 * y-prosemirror remembers such a selection as a position only. If somebody else moved the block or changed its type,
 * another block was selected afterwards, and the next key replaced or deleted that one; or there was no node at that
 * position, and the error kept the change from being shown. So the block is found again by its id.
 *
 * Call with the selection from before, after the changed part was replaced in the transaction.
 */
export function keepBlockSelected(tr: Transaction, before: NodeSelection): void {
  const { id, part } = blockOf(before)
  const now = tr.selection
  if (now instanceof NodeSelection && now.node.type === before.node.type && blockOf(now).id === id) return
  const at = id === null || part === 'inside' ? null : positionOf(tr.doc, id)
  // The block is gone, or the node was a small one in a text: the place nearby that ProseMirror chose, but as a caret
  // rather than with something else selected.
  if (at === null) {
    if (now instanceof NodeSelection) tr.setSelection(textNear(tr.doc.resolve(now.from)) ?? now)
    return
  }
  const position = part === 'content' ? at + 1 : at
  const node = tr.doc.nodeAt(position)
  if (node && !node.inlineContent && NodeSelection.isSelectable(node))
    tr.setSelection(NodeSelection.create(tr.doc, position))
  else tr.setSelection(Selection.near(tr.doc.resolve(at + 1)))
}

/** The id of the block that a selected node is or is in, and what of the block it is. */
function blockOf({ node, $from }: NodeSelection): { id: string | null; part: 'block' | 'content' | 'inside' } {
  if (typeof node.attrs['id'] === 'string') return { id: node.attrs['id'], part: 'block' }
  for (let depth = $from.depth; depth > 0; depth--) {
    const { id } = $from.node(depth).attrs as { id?: unknown }
    if (typeof id === 'string') return { id, part: depth === $from.depth ? 'content' : 'inside' }
  }
  return { id: null, part: 'inside' }
}

function positionOf(doc: Node, id: string): number | null {
  let found: number | null = null
  doc.descendants((node, position) => {
    if (found === null && node.attrs['id'] === id) found = position
    return found === null && !node.isTextblock
  })
  return found
}

const textNear = ($pos: ResolvedPos): Selection | null =>
  Selection.findFrom($pos, 1, true) ?? Selection.findFrom($pos, -1, true)
