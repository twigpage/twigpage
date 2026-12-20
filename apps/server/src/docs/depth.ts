import * as Y from 'yjs'

/**
 * How deep an update would nest elements in a document, found before it is applied. Merging, repairing and reading a
 * page walk its elements with recursion, in our code, in Yjs and in ProseMirror; a few thousand levels overflow the
 * stack, and once such a state is applied or stored nobody can open the page any more. So a browser's update that
 * nests deeper than any page people can make is refused before it touches the document (`MAX_DOC_DEPTH`).
 *
 * An update names the element around a new item only if the item has no neighbour; otherwise it is the element of
 * its neighbour, which may be in the update or in the document. Where neither is known yet, the item counts as if it
 * were at the top: the depth found is never more than the real one. Updates that Yjs keeps back because something they
 * build on is missing (`pendingStructs`) are counted again with each next update, which can complete them.
 *
 * Costs next to nothing for typing: an update without new elements is not looked at further. Everything else is linear
 * in the size of the update, without recursion.
 */

// biome-ignore lint/suspicious/noExplicitAny: the event type of a Yjs type is of no interest here.
type AnyType = Y.AbstractType<any>

/** Whether applying `update` to `doc` would make an element deeper than `limit` (the page's own group is level 1). */
export function isTooDeep(doc: Y.Doc, update: Uint8Array, limit: number): boolean {
  // Yjs keeps what waits in its second update format.
  const pending = doc.store.pendingStructs?.update
  const structs = [...Y.decodeUpdate(update).structs, ...(pending ? Y.decodeUpdateV2(pending).structs : [])]
  const items = structs.filter((struct): struct is Y.Item => struct instanceof Y.Item)
  if (!items.some((item) => item.content instanceof Y.ContentType)) return false
  const depths = new Depths(doc, items, limit)
  return items.some((item) => {
    if (!(item.content instanceof Y.ContentType)) return false
    const around = depths.around(item)
    return around + 1 > limit
  })
}

class Depths {
  readonly #doc: Y.Doc
  readonly #limit: number
  /** The new items of each client, sorted by clock. */
  readonly #byClient = new Map<number, Y.Item[]>()
  /** Depth of the element around a new item, at least. */
  readonly #around = new Map<Y.Item, number>()
  readonly #ofType = new Map<AnyType, number>()

  constructor(doc: Y.Doc, items: readonly Y.Item[], limit: number) {
    this.#doc = doc
    this.#limit = limit
    for (const item of items) {
      const list = this.#byClient.get(item.id.client) ?? []
      list.push(item)
      this.#byClient.set(item.id.client, list)
    }
    for (const list of this.#byClient.values()) list.sort((a, b) => a.id.clock - b.id.clock)
  }

  /** The depth of the element around a new item. Iterative: chains of neighbours can be as long as the update. */
  around(start: Y.Item): number {
    // Each step: the depth around `item` is the depth around the next one plus `add`.
    const steps: { item: Y.Item; add: number }[] = []
    let item = start
    let found = 0
    const seen = new Set<Y.Item>()
    for (;;) {
      // A hand-made update can name neighbours in a circle; Yjs cannot place such items either.
      if (seen.has(item)) break
      seen.add(item)
      if (this.#around.has(item)) {
        found = this.#around.get(item)!
        break
      }
      const { parent } = item as { parent: unknown }
      if (typeof parent === 'string') {
        // Directly in a root type of the document.
        found = 0
        steps.push({ item, add: 0 })
        break
      }
      const near = parent instanceof Y.ID ? parent : (item.origin ?? item.rightOrigin)
      const added = near && this.#newItem(near)
      if (added) {
        // Inside the element the other new item makes, or next to it.
        steps.push({ item, add: parent instanceof Y.ID ? 1 : 0 })
        item = added
        continue
      }
      const old = near && this.#oldItem(near)
      steps.push({ item, add: 0 })
      // Unknown so far: at least at the top.
      if (!old) found = 0
      else if (parent instanceof Y.ID)
        found = old.content instanceof Y.ContentType ? this.#depthOf(old.content.type) : 0
      else found = this.#depthOf(old.parent as AnyType)
      break
    }
    for (let at = steps.length - 1; at >= 0; at--) {
      const { item: one, add } = steps[at]!
      found += add
      this.#around.set(one, found)
    }
    return found
  }

  #newItem(id: Y.ID): Y.Item | null {
    const list = this.#byClient.get(id.client)
    if (!list) return null
    let low = 0
    let high = list.length
    while (low < high) {
      const middle = (low + high) >> 1
      const { id: own, length } = list[middle]!
      if (own.clock + length <= id.clock) low = middle + 1
      else high = middle
    }
    const item = list[low]
    return item && item.id.clock <= id.clock ? item : null
  }

  #oldItem(id: Y.ID): Y.Item | null {
    const { store } = this.#doc
    if (id.clock >= Y.getState(store, id.client)) return null
    const item = Y.getItem(store, id)
    return item instanceof Y.Item ? item : null
  }

  /** Depth of an element of the document; stops counting above the limit (old pages may be deeper). */
  #depthOf(type: AnyType): number {
    const known = this.#ofType.get(type)
    if (known !== undefined) return known
    let depth = 0
    for (let at = type; at._item && depth <= this.#limit; at = at._item.parent as AnyType) depth++
    this.#ofType.set(type, depth)
    return depth
  }
}
