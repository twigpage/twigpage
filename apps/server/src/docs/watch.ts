import * as Y from 'yjs'

/**
 * What people do in a document while the server computes a change from a copy of it. Yjs merges the two, with one gap:
 * what somebody writes into an element that the change deletes goes away with the element, and what the change writes
 * into an element that somebody deleted never shows. A change deletes the elements of blocks it removes, of blocks it
 * moves (they get new ones) and of text whose block becomes another type. `live.ts` asks here before it applies a
 * change, and computes it again if there is a clash. Everything else on the page may change meanwhile.
 */

// biome-ignore lint/suspicious/noExplicitAny: the event type of a Yjs type is of no interest here.
type AnyType = Y.AbstractType<any>
type DeleteSet = Y.Transaction['deleteSet']

/** Notes what happens to a document from now on. `stop` must be called in the end. */
export class Watch {
  readonly #doc: Y.Doc
  /** Elements and texts whose own content changed. */
  readonly #touched = new Set<AnyType>()
  #deleted: DeleteSet[] = []
  #seen = false
  readonly #note = (transaction: Y.Transaction) => {
    for (const type of transaction.changed.keys()) {
      this.#touched.add(type)
      // Content, not the stamps of saves.
      if (type instanceof Y.XmlFragment || type instanceof Y.XmlText) this.#seen = true
    }
    if (transaction.deleteSet.clients.size > 0) this.#deleted.push(transaction.deleteSet)
  }

  constructor(doc: Y.Doc) {
    this.#doc = doc
    doc.on('afterTransaction', this.#note)
  }

  stop(): void {
    this.#doc.off('afterTransaction', this.#note)
  }

  /** Whether the content changed since the start, also before a `restart`. */
  get seen(): boolean {
    return this.#seen
  }

  /** Forgets what happened so far. */
  restart(): void {
    this.#touched.clear()
    this.#deleted = []
  }

  /** Whether the update would take away something new, or writes or deletes where something was deleted meanwhile. */
  clashes(update: Uint8Array): boolean {
    if (this.#touched.size === 0) return false
    const { structs, ds } = Y.decodeUpdate(update)
    for (const type of this.#touched) if (isWithin(type, ds)) return true
    if (this.#deleted.length === 0) return false
    return this.#deleted.some((deleted) => overlap(deleted, ds)) || structs.some((struct) => this.#isLost(struct))
  }

  /** Whether new content belongs into an element that is deleted by now. */
  #isLost(struct: Y.Item | Y.GC | { id: Y.ID }): boolean {
    if (!(struct instanceof Y.Item)) return false
    // Where an item belongs is written as its neighbour, or as its parent if it has none.
    const parent = struct.parent as unknown
    const id = struct.origin ?? struct.rightOrigin ?? (parent instanceof Y.ID ? parent : null)
    if (id === null || id.clock >= Y.getState(this.#doc.store, id.client)) return false
    const item = Y.getItem(this.#doc.store, id) as Y.Item | Y.GC
    // Yjs forgets what an item was when the element around it is deleted.
    if (!(item instanceof Y.Item)) return true
    if (id === parent) return item.deleted
    return (item.parent as AnyType)._item?.deleted ?? false
  }
}

/** Whether a set of deletions takes away a type, by itself or with something around it. */
function isWithin(type: AnyType, deleted: DeleteSet): boolean {
  for (let item = type._item; item !== null; item = (item.parent as AnyType)._item)
    if (Y.isDeleted(deleted, item.id)) return true
  return false
}

/** Whether two sets delete the same thing. Yjs sorts the deletions of each client by their position. */
function overlap(a: DeleteSet, b: DeleteSet): boolean {
  for (const [client, ours] of a.clients) {
    const theirs = b.clients.get(client) ?? []
    let at = 0
    for (const { clock, len } of ours) {
      while (at < theirs.length && theirs[at]!.clock + theirs[at]!.len <= clock) at++
      if (at < theirs.length && theirs[at]!.clock < clock + len) return true
    }
  }
  return false
}
