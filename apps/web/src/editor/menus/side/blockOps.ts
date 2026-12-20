/** Block operations of the side menu that do not need React, so they can be tested on a headless editor. */

interface BlockLike {
  id?: string
  children?: BlockLike[]
  [key: string]: unknown
}

/** A copy without ids: the editor gives the copy and all its children new ids, so links keep pointing at the original. */
export function withoutIds<T extends BlockLike>(block: T): Omit<T, 'id'> {
  const { id: _id, children, ...rest } = block
  return { ...rest, ...(children ? { children: children.map(withoutIds) } : {}) } as Omit<T, 'id'>
}

/** The blocks an action of the drag handle applies to: all selected blocks if the handle's block is one of them. */
export function targetBlockIds(handleBlockId: string, selectedIds: readonly string[] | undefined): string[] {
  return selectedIds?.includes(handleBlockId) ? [...selectedIds] : [handleBlockId]
}
