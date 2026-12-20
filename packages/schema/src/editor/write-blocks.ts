import { updateYFragment } from 'y-prosemirror'
import * as Y from 'yjs'

/**
 * Writes blocks of the editor into a Yjs document, for the server and for browsers.
 *
 * `updateYFragment` pairs the children of a block group by position: when a block moves or goes away, every block in
 * between was rewritten into its neighbour's Yjs element, deleting the text people had typed and inserting it again.
 * Their edits made at the same time then landed in the wrong block, and text they deleted came back. So block groups
 * are matched by block id first: kept blocks keep their Yjs elements, and `updateYFragment` only compares a block with
 * the same block.
 */

/** What this needs of a ProseMirror node. */
interface PmNode {
  readonly type: { readonly name: string }
  readonly attrs: Readonly<Record<string, unknown>>
  readonly children: readonly PmNode[]
  readonly nodeSize: number
  readonly inlineContent: boolean
}

/** What `updateYFragment` keeps between calls: which Yjs type stands for which ProseMirror node. */
export interface WriteMeta {
  mapping: Map<Y.AbstractType<unknown>, unknown>
  isOMark: Map<unknown, unknown>
  /**
   * Browsers: elements that the editor shows with other children than they have, because the schema does not allow
   * what changes made at the same moment left there (see `fitNodes.ts` of the web app). Their hidden children are
   * never written; the server repairs such elements.
   */
  partial?: ReadonlySet<Y.XmlElement>
}

/**
 * What a browser maps an element to that it does not show. `nodeSize`: the size of what the editor shows in its place,
 * so that positions after it are right.
 */
export interface HiddenPart {
  readonly hidden: true
  readonly nodeSize: number
}

export const isHiddenPart = (value: unknown): value is HiddenPart =>
  typeof value === 'object' && value !== null && (value as Partial<HiddenPart>).hidden === true

/** Nodes a browser shows for a part that is missing in Yjs. They are written only when somebody changed them. */
export const standIns = new WeakSet<object>()

const isHidden = (meta: WriteMeta, type: unknown): boolean =>
  isHiddenPart(meta.mapping.get(type as Y.AbstractType<unknown>))

const NONE: ReadonlySet<string> = new Set()

/** A block is the same one if it has the same id, and the same kind of element: a paragraph cannot become columns. */
const blockKey = (name: string, id: unknown): string | null => (typeof id === 'string' ? `${name} ${id}` : null)
const yKey = (node: unknown): string | null =>
  node instanceof Y.XmlElement ? blockKey(node.nodeName, node.getAttribute('id')) : null
const pKey = (node: PmNode): string | null => blockKey(node.type.name, node.attrs['id'])

/**
 * Writes a block, or the blocks of a group, a column list or a column, into its Yjs element. `moved`: ids of blocks
 * that the change moved, so that they, and not the blocks around them, get new elements.
 */
export function writeBlock(
  doc: Y.Doc,
  yBlock: Y.XmlElement,
  pBlock: PmNode,
  meta: WriteMeta,
  moved: ReadonlySet<string> = NONE,
): void {
  const isContainer = yBlock.nodeName === 'blockContainer'
  const yNested = isContainer
    ? yBlock
        .toArray()
        .find((child) => child instanceof Y.XmlElement && child.nodeName === 'blockGroup' && !isHidden(meta, child))
    : yBlock
  const pNested = isContainer ? pBlock.children.find((child) => child.type.name === 'blockGroup') : pBlock
  // Nested blocks first, by id; then the block itself, whose nested blocks already match and are left alone.
  if (yNested instanceof Y.XmlElement && pNested) writeGroup(doc, yNested, pNested, meta, moved)
  // `updateYFragment` pairs children by position and would delete what the editor does not show.
  if (holdsPartial(meta, yBlock) && !pBlock.inlineContent) writeShown(doc, yBlock, pBlock, meta, moved)
  else updateYFragment(doc, yBlock, pBlock as never, meta as never)
}

/** Whether an element is or holds one that the editor shows with other children. */
function holdsPartial({ partial }: WriteMeta, element: Y.XmlElement): boolean {
  if (!partial || partial.size === 0) return false
  for (const one of partial)
    for (let at: { parent: unknown } | null = one; at; at = at.parent as { parent: unknown } | null)
      if (at === element) return true
  return false
}

/**
 * Writes the children that the editor shows, each into the element of the same kind in the same order; leaves hidden
 * ones alone and writes a stand-in only once it was changed. Like `updateYFragment` otherwise.
 */
function writeShown(doc: Y.Doc, yElement: Y.XmlElement, pNode: PmNode, meta: WriteMeta, moved: ReadonlySet<string>) {
  writeAttributes(yElement, pNode)
  const shown = yElement.toArray().filter((child) => !isHidden(meta, child))
  const remove = (child: (typeof shown)[number]) => {
    meta.mapping.delete(child as Y.AbstractType<unknown>)
    yElement.delete(yElement.toArray().indexOf(child), 1)
  }
  let at = 0
  for (const pChild of pNode.children) {
    if (standIns.has(pChild)) continue
    let found = at
    while (found < shown.length && !isSame(shown[found], pChild)) found++
    if (found < shown.length) {
      // What is in between was removed by the person.
      for (; at < found; at++) remove(shown[at]!)
      const yChild = shown[at++] as Y.XmlElement
      if (meta.mapping.get(yChild as Y.AbstractType<unknown>) !== pChild) writeBlock(doc, yChild, pChild, meta, moved)
      continue
    }
    const element = new Y.XmlElement(pChild.type.name)
    const next = shown[at]
    yElement.insert(next ? yElement.toArray().indexOf(next) : yElement.length, [element])
    updateYFragment(doc, element, pChild as never, meta as never)
  }
  for (; at < shown.length; at++) remove(shown[at]!)
  meta.mapping.set(yElement as Y.AbstractType<unknown>, pNode)
}

const isSame = (yChild: unknown, pChild: PmNode): boolean =>
  yChild instanceof Y.XmlElement &&
  yChild.nodeName === pChild.type.name &&
  (typeof pChild.attrs['id'] !== 'string' || yChild.getAttribute('id') === pChild.attrs['id'])

/** As `updateYFragment` writes them. */
function writeAttributes(yElement: Y.XmlElement, pNode: PmNode): void {
  const yAttributes = yElement.getAttributes() as Record<string, unknown>
  for (const [key, value] of Object.entries(pNode.attrs)) {
    if (key === 'ychange') continue
    if (value === null) yElement.removeAttribute(key)
    else if (yAttributes[key] !== value) yElement.setAttribute(key, value as string)
  }
  for (const key of Object.keys(yAttributes)) if (pNode.attrs[key] === undefined) yElement.removeAttribute(key)
}

function writeGroup(
  doc: Y.Doc,
  yGroup: Y.XmlElement,
  pGroup: PmNode,
  meta: WriteMeta,
  moved: ReadonlySet<string>,
): void {
  const all = yGroup.toArray()
  // Blocks the editor does not show stay where they are; blocks it shows for nothing in Yjs are not written.
  const yKids = meta.partial?.size ? all.filter((child) => !isHidden(meta, child)) : all
  const yIds = numbered(yKids.map(yKey))
  const pKids = meta.partial?.size ? pGroup.children.filter((child) => !standIns.has(child)) : pGroup.children
  const pIds = numbered(pKids.map(pKey))
  // Anything that is not a list of blocks is left to `updateYFragment`.
  if (yIds.includes(null) || pIds.includes(null)) return
  // The most content stays in place; a block the change moved counts for almost nothing.
  const weights = pKids.map((child) => (moved.has(child.attrs['id'] as string) ? 1 : child.nodeSize + 1))
  const keep = keptIndexes(yIds as string[], pIds as string[], weights)
  const isAll = yKids === all
  for (let index = yKids.length - 1; index >= 0; index--) {
    if (keep.has(index)) continue
    meta.mapping.delete(yKids[index] as Y.AbstractType<unknown>)
    yGroup.delete(isAll ? index : yGroup.toArray().indexOf(yKids[index]!), 1)
  }
  const kept = yKids.filter((_, index) => keep.has(index)) as Y.XmlElement[]
  let next = 0
  let previous: Y.XmlElement | null = null
  const keptIds = yIds.filter((_, index) => keep.has(index))
  for (const [index, pKid] of pKids.entries()) {
    const current = kept[next]
    if (current && keptIds[next] === pIds[index]) {
      if (meta.mapping.get(current as Y.AbstractType<unknown>) !== pKid) writeBlock(doc, current, pKid, meta, moved)
      previous = current
      next += 1
    } else {
      // A new or moved block: a new element, filled by `updateYFragment` (an empty element has nothing to mix up).
      const element = new Y.XmlElement(pKid.type.name)
      yGroup.insertAfter(previous, [element])
      updateYFragment(doc, element, pKid as never, meta as never)
      previous = element
    }
  }
  // Columns have properties of their own, which `writeBlock` still has to compare.
  if (yGroup.nodeName === 'blockGroup') meta.mapping.set(yGroup as Y.AbstractType<unknown>, pGroup)
}

/**
 * Keys that are unique: the second and later block with the same id get its number. Two people who move the same
 * block at the same moment leave two copies until the server keeps one; meanwhile the browser shows both. Left to
 * `updateYFragment`, which pairs blocks by position, a move next to them rewrote the blocks in place: another block's
 * id and text in an element of the copy, whose author's undo then deleted that block.
 */
function numbered(keys: readonly (string | null)[]): (string | null)[] {
  const seen = new Map<string, number>()
  return keys.map((key) => {
    if (key === null) return null
    const count = seen.get(key) ?? 0
    seen.set(key, count + 1)
    return count === 0 ? key : `${key}\u0000${count}`
  })
}

/**
 * Indexes of the Yjs blocks that stay where they are: the common subsequence of both id lists with the most weight.
 * Ids are unique, so that is the heaviest increasing run of old positions in the new order (Fenwick tree, n log n).
 */
function keptIndexes(yIds: string[], pIds: string[], weights: number[]): Set<number> {
  const position = new Map(yIds.map((id, index) => [id, index]))
  // Per Fenwick node: best total weight of a run ending at an old position in its range, and the entry it ends with.
  const best = new Array<number>(yIds.length + 1).fill(0)
  const bestAt = new Array<number>(yIds.length + 1).fill(-1)
  const entries: { old: number; previous: number }[] = []
  let top = { total: 0, at: -1 }
  for (const [index, id] of pIds.entries()) {
    const old = position.get(id)
    if (old === undefined) continue
    let total = 0
    let previous = -1
    for (let i = old; i > 0; i -= i & -i)
      if (best[i]! > total) {
        total = best[i]!
        previous = bestAt[i]!
      }
    total += weights[index]!
    const entry = entries.push({ old, previous }) - 1
    for (let i = old + 1; i <= yIds.length; i += i & -i)
      if (total > best[i]!) {
        best[i] = total
        bestAt[i] = entry
      }
    if (total > top.total) top = { total, at: entry }
  }
  const kept = new Set<number>()
  for (let at = top.at; at !== -1; at = entries[at]!.previous) kept.add(entries[at]!.old)
  return kept
}
