import { createExtension } from '@blocknote/core'
import { MAX_EDITOR_DEPTH } from '@twigpage/schema/editor'
import type { Fragment, Node } from 'prosemirror-model'
import { Plugin, type Transaction } from 'prosemirror-state'
import { ReplaceAroundStep, ReplaceStep } from 'prosemirror-transform'
import { ySyncPluginKey } from 'y-prosemirror'

/**
 * Stops changes that would nest the page deeper than `MAX_EDITOR_DEPTH`, for example Tab pressed again and again, or a
 * deep paste into a deep block: the block stays where it is. The server refuses much deeper updates (`MAX_DOC_DEPTH`)
 * and ends the connection, so the editor must never make one. Depth is counted like the server does: the page's own
 * group is level 1, a text is one level below its paragraph.
 *
 * Only what this tab does is checked; changes of others come from the server, which has checked them.
 */
export function isTooDeep(tr: Transaction, limit = MAX_EDITOR_DEPTH): boolean {
  if (!tr.docChanged || tr.getMeta(ySyncPluginKey)?.isChangeOrigin) return false
  return tr.steps.some((step, index) => {
    if (!(step instanceof ReplaceStep || step instanceof ReplaceAroundStep)) return false
    // The whole range: a step that wraps blocks changes only its edges, but everything in between gets deeper.
    const after = tr.mapping.slice(index)
    const from = after.map(step.from, -1)
    const to = Math.max(from, after.map(step.to, 1))
    return deepestIn(tr.doc, from, to) > limit
  })
}

/** The deepest level of anything between two positions. Without recursion, and only as costly as the range is long. */
export function deepestIn(doc: Node, from: number, to: number): number {
  const slice = doc.slice(from, to)
  const base = doc.resolve(from).depth - slice.openStart
  return base + deepestOf(slice.content)
}

function deepestOf(content: Fragment): number {
  const stack: [Fragment, number][] = [[content, 1]]
  let deepest = 0
  for (let next = stack.pop(); next; next = stack.pop()) {
    const [fragment, depth] = next
    fragment.forEach((node) => {
      if (depth > deepest) deepest = depth
      if (node.childCount > 0) stack.push([node.content, depth + 1])
    })
  }
  return deepest
}

export const depthLimitExtension = createExtension({
  key: 'twigpageDepthLimit',
  prosemirrorPlugins: [new Plugin({ filterTransaction: (tr) => !isTooDeep(tr) })],
})
