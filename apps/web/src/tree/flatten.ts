import type { TreeNode } from '@twigpage/schema/api'

export type TreeRow =
  | { kind: 'node'; node: TreeNode; depth: number; position: number; siblings: number; expanded: boolean }
  | { kind: 'loading'; parentId: string; depth: number }

/**
 * Turns the loaded levels into the visible rows, depth first. `children(null)` is the top level. A level that is
 * expanded but not loaded yet shows one loading row.
 */
export function flattenTree(
  children: (parentId: string | null) => TreeNode[] | undefined,
  isExpanded: (id: string) => boolean,
): TreeRow[] {
  const rows: TreeRow[] = []
  const visit = (parentId: string | null, depth: number, path: Set<string>) => {
    const level = children(parentId)
    if (!level) {
      if (parentId) rows.push({ kind: 'loading', parentId, depth })
      return
    }
    level.forEach((node, position) => {
      const expanded = node.hasChildren && isExpanded(node.id)
      rows.push({ kind: 'node', node, depth, position, siblings: level.length, expanded })
      // The path guard protects against a loop in stale cached data after simultaneous moves.
      if (expanded && !path.has(node.id)) visit(node.id, depth + 1, new Set(path).add(node.id))
    })
  }
  visit(null, 0, new Set())
  return rows
}

/** Ids of expanded pages whose children are visible and therefore must be loaded. */
export function neededLevels(
  children: (parentId: string | null) => TreeNode[] | undefined,
  isExpanded: (id: string) => boolean,
): string[] {
  const needed: string[] = []
  const visit = (parentId: string | null, path: Set<string>) => {
    for (const node of children(parentId) ?? []) {
      if (node.hasChildren && isExpanded(node.id) && !path.has(node.id)) {
        needed.push(node.id)
        visit(node.id, new Set(path).add(node.id))
      }
    }
  }
  visit(null, new Set())
  return needed
}

export type DropPosition = 'before' | 'after' | 'inside'

/** Where a page lands, in the terms of the move API. */
export interface DropTarget {
  spaceId: string
  parentId: string | null
  after?: string | null
  before?: string | null
}

export function dropTarget(over: TreeNode, position: DropPosition): DropTarget {
  if (position === 'inside') return { spaceId: over.spaceId, parentId: over.id }
  if (position === 'before') return { spaceId: over.spaceId, parentId: over.parentId, before: over.id }
  return { spaceId: over.spaceId, parentId: over.parentId, after: over.id }
}

/** Places a node into a sibling list according to the placement, as the server will. */
export function placeInList(
  list: TreeNode[],
  node: TreeNode,
  target: { after?: string | null; before?: string | null },
) {
  const rest = list.filter((n) => n.id !== node.id)
  let index = rest.length
  if (target.after === null) index = 0
  else if (target.after) {
    const i = rest.findIndex((n) => n.id === target.after)
    if (i >= 0) index = i + 1
  } else if (target.before) {
    const i = rest.findIndex((n) => n.id === target.before)
    if (i >= 0) index = i
  }
  return [...rest.slice(0, index), node, ...rest.slice(index)]
}

/**
 * True if `candidate` is the page itself or lies below it in the loaded tree. Used to refuse drops into a page's own
 * subtree before asking the server, which checks it again.
 */
export function isInside(
  pageId: string,
  candidate: string | null,
  parentOf: (id: string) => string | null | undefined,
): boolean {
  let current = candidate
  const seen = new Set<string>()
  while (current && !seen.has(current)) {
    if (current === pageId) return true
    seen.add(current)
    current = parentOf(current) ?? null
  }
  return false
}
