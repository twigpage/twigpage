import { isServerClientId, isWithoutText, serverClientId } from '@twigpage/schema/editor'
import * as Y from 'yjs'
import { OwnWords, type Written } from './own-words.ts'
import { allSuspects, type Copy, repairBlocks, suspectsIn } from './repair-blocks.ts'
import { areAttributesWithin, isWithin } from './within.ts'

/**
 * Keeps what people write into a block that somebody else moves, changes or deletes at the same time.
 *
 * Yjs merges changes made at the same time, with one gap: what is in an element goes away with the element, also if the
 * one who deletes it has not seen it yet. Moving a block or making a heading of it deletes elements as well and writes
 * the same text into new ones. So every update goes through here on its way into an open document. What it takes away
 * without knowing it, and what it brings for an element that is gone (a "stray"), is put where the text around it is
 * now. If that is not there any more, the caller gets it, so that it can be kept elsewhere and its author be told.
 *
 * If two people move the same block at the same time, Yjs keeps both copies. One of them goes away again here. Only
 * the process that a copy reaches first decides that, or else two processes could each remove the other one.
 */

// biome-ignore lint/suspicious/noExplicitAny: the event type of a Yjs type is of no interest here.
type AnyType = Y.AbstractType<any>
type DeleteSet = Y.Transaction['deleteSet']

/** Something written into an element that is gone. */
export interface Stray {
  id: Y.ID
  length: number
  /** Its neighbours when it was written, and the element around it if known. */
  origin: Y.ID | null
  rightOrigin: Y.ID | null
  parent: Y.ID | null
  /** Name of the attribute, if it is one. */
  key: string | null
  content: Y.Item['content']
  /** It came with the update. Otherwise the update took it away. */
  isLate: boolean
}

/** How something gone relates to what stands for it now: it is the same, or next to it, or directly inside. */
type Relation = 'is' | 'after' | 'before' | 'in'

/** Some neighbouring items that are gone, and what stands for them now. */
interface Trace {
  clock: number
  length: number
  to: Y.ID
  relation: Relation
  /** The text it was in; null for anything but text. */
  text: Y.ID | null
}

type TracesByClient = Map<number, { list: Trace[]; isSorted: boolean }>

/** One block that is there twice, because two people moved it. */
interface Twin {
  id: string
  home: AnyType
  copy: AnyType
}

interface Place {
  parent: AnyType
  left: Y.Item | null
  right: Y.Item | null
  key: string | null
  text: Y.ID | null
}

/** More than a whole long page needs. Then the older ones are forgotten, and what comes late for them is a stray. */
const MAX_TRACES = 50_000

const typeOf = (item: Y.Item): AnyType | null => (item.content instanceof Y.ContentType ? item.content.type : null)
const parentOf = (item: Y.Item): AnyType => item.parent as AnyType
/** Whether the element around an item is deleted. */
const isGone = (item: Y.Item): boolean => parentOf(item)._item?.deleted ?? false
const moved = (id: Y.ID, by: number): Y.ID => (by === 0 ? id : Y.createID(id.client, id.clock + by))
const isTextual = ({ content }: Stray): boolean =>
  !(content instanceof Y.ContentType || content instanceof Y.ContentAny)

/** Where the content of deleted elements is now. */
class Traces {
  readonly #doc: Y.Doc
  readonly #traces: TracesByClient = new Map()
  /** Whether a text must be the same on both sides of what is put into it. */
  readonly #isStrict: boolean
  #count = 0
  /** Blocks that were written again, by their id: the element that is the block now. */
  readonly #homes = new Map<string, Y.ID>()

  constructor(doc: Y.Doc, isStrict: boolean) {
    this.#doc = doc
    this.#isStrict = isStrict
  }

  get isEmpty(): boolean {
    return this.#count === 0
  }

  get all(): TracesByClient {
    return this.#traces
  }

  /** Whether a stray belongs to something that the same person wrote. */
  adjoins({ id, origin, rightOrigin, parent }: Stray): boolean {
    const isKnown = (near: Y.ID | null) => near !== null && !this.#within(near, 1).next().done
    return this.#traces.has(id.client) && [origin, rightOrigin, parent].some(isKnown)
  }

  add(id: Y.ID, length: number, to: Y.ID, relation: Relation = 'is', text: Y.ID | null = null): void {
    const entry = this.#traces.get(id.client) ?? { list: [], isSorted: true }
    this.#traces.set(id.client, entry)
    const last = entry.list.at(-1)
    if (last && last.clock > id.clock) entry.isSorted = false
    entry.list.push({ clock: id.clock, length, to, relation, text })
    this.#count += 1
  }

  /** Makes room if too much is remembered. */
  trim(): void {
    if (this.#count <= MAX_TRACES) return
    this.#traces.clear()
    this.#homes.clear()
    this.#count = 0
  }

  /** The traces of a range of items, in order. */
  *#within({ client, clock }: Y.ID, length: number): Generator<Trace> {
    const entry = this.#traces.get(client)
    if (!entry) return
    const { list } = entry
    if (!entry.isSorted) list.sort((a, b) => a.clock - b.clock)
    entry.isSorted = true
    let low = 0
    let high = list.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (list[middle]!.clock + list[middle]!.length <= clock) low = middle + 1
      else high = middle
    }
    for (let at = low; at < list.length && list[at]!.clock < clock + length; at++) yield list[at]!
  }

  /** What stands for an item now, also if it has been moved several times. */
  #find(start: Y.ID, isElement = false): { item: Y.Item; id: Y.ID; relation: Relation; text: Y.ID | null } | null {
    const { store } = this.#doc
    let id = start
    let relation: Relation = 'is'
    let text: Y.ID | null = null
    for (;;) {
      const item = id.clock < Y.getState(store, id.client) ? (Y.getItem(store, id) as Y.Item | Y.GC) : null
      if (item instanceof Y.Item && !(isElement ? item.deleted : isGone(item))) return { item, id, relation, text }
      const [trace] = this.#within(id, 1)
      if (!trace) return null
      if (trace.relation !== 'is') relation = trace.relation
      text ??= trace.text
      id = moved(trace.to, trace.relation === 'is' ? id.clock - trace.clock : 0)
      isElement ||= relation === 'in'
    }
  }

  /** The element that stands for one that is gone. */
  elementOf(id: Y.ID | null): AnyType | null {
    const found = id && this.#find(id, true)
    return found && typeOf(found.item)
  }

  #placeFor(transaction: Y.Transaction, stray: Stray): Place | null {
    const { store } = this.#doc
    const { origin, rightOrigin, parent, key } = stray
    const block = typeIn(stray) && this.elementOf(parent)
    if (block && isBlockContainer(block)) {
      // The order in a block is always the same: its content, then its group.
      const left = isBlockGroup(typeIn(stray)) ? lastOf(block) : null
      return { parent: block, left, right: left ? null : block._start, key: null, text: null }
    }
    if (parent !== null && (key !== null || (origin === null && rightOrigin === null))) {
      const element = this.elementOf(parent)
      if (!element) return null
      if (key !== null) return { parent: element, left: element._map.get(key) ?? null, right: null, key, text: null }
      // Written into an element that was empty. If it is not any more, the text around it is not the same.
      const isFree = element._length === 0 || isBlockGroup(element)
      return isFree ? { ...this.#startOf(element, stray), text: parent } : null
    }
    const neighbour = origin ?? rightOrigin
    const found = neighbour && this.#find(neighbour)
    if (!found || (this.#isStrict && rightOrigin && !this.#find(rightOrigin))) return null
    const { item, id, text } = found
    if (found.relation === 'in') {
      const element = typeOf(item)
      return element && { ...this.#startOf(element, stray), text }
    }
    const isAfter = found.relation === 'after' || (found.relation === 'is' && origin !== null)
    if (item.parentSub !== null) {
      const element = parentOf(item)
      return { parent: element, left: element._map.get(item.parentSub) ?? null, right: null, key: item.parentSub, text }
    }
    const left = isAfter ? Y.getItemCleanEnd(transaction, store, id) : Y.getItemCleanStart(transaction, id).left
    return { parent: parentOf(item), left, right: left ? left.right : parentOf(item)._start, key: null, text }
  }

  /** The start of an element. Text needs a text node there. */
  #startOf(element: AnyType, stray: Stray): Omit<Place, 'text'> {
    let parent = withText(element)
    if (isTextual(stray) && parent instanceof Y.XmlElement) {
      const first = parent.toArray()[0]
      const node = first instanceof Y.XmlText ? first : new Y.XmlText()
      if (node !== first) parent.insert(0, [node])
      parent = node
    }
    return { parent, left: null, right: parent._start, key: null }
  }

  write(transaction: Y.Transaction, stray: Stray, place: Place): void {
    const { store, clientID } = this.#doc
    const { parent, left, right, key, text } = place
    const id = Y.createID(clientID, Y.getState(store, clientID))
    const origin = left?.lastId ?? null
    new Y.Item(id, left, origin, right, right?.id ?? null, parent, key, stray.content).integrate(transaction, 0)
    this.add(stray.id, stray.length, id, 'is', text)
  }

  /** Writes each stray where the content around it is now. Returns those that have no such place. */
  place(transaction: Y.Transaction, strays: readonly Stray[]): Stray[] {
    let rest = [...strays]
    for (let before = -1; before !== rest.length && rest.length > 0; ) {
      before = rest.length
      rest = rest.filter((stray) => {
        // A block that is there already: only what is in it may be missing.
        if (typeIn(stray) && this.elementOf(stray.id)) return false
        const place = this.#placeFor(transaction, stray)
        if (!place) return true
        // A block can have only one content and one group. Changing its type writes another content: the block has two
        // then, and the repair decides between them as if two people had changed the type (`repairBlocks`).
        const part = this.#isStrict ? partOf(stray, place.parent) : null
        if (!part) this.write(transaction, stray, place)
        else if (isBlockGroup(part)) this.add(stray.id, 1, part._item!.id)
        else this.write(transaction, stray, { ...place, left: part._item, right: part._item!.right })
        return false
      })
    }
    for (const stray of strays) {
      const element = typeIn(stray) && this.elementOf(stray.id)
      if (!element) continue
      if (element._map.has('id') && !this.#homeOf(blockId(element)))
        this.#homes.set(blockId(element), element._item!.id)
      // All blocks of a group can be somewhere else already.
      if (isBlockGroup(element) && element._length === 0) element._item!.delete(transaction)
    }
    return rest
  }

  /**
   * Deletes the characters that somebody deleted in a text that is somewhere else now. Who knows that the whole text
   * was deleted there did not mean its characters. An element written here for its author goes as well, unless somebody
   * else has written into it since: whoever deletes or moves a block does not mean words that they have not seen.
   */
  remove(transaction: Y.Transaction, deletions: DeleteSet): void {
    if (this.isEmpty) return
    const { store } = this.#doc
    const gone: { id: Y.ID; length: number }[] = []
    const elements: Y.Item[] = []
    /** Everything that stands for something deleted. */
    const meant: Parameters<typeof rangesOf>[0][number][] = []
    // Without recursion: a block moved thousands of times has a chain of traces that long.
    const work: { start: Y.ID; length: number; isMeant: boolean }[] = []
    for (const [client, ranges] of deletions.clients)
      for (const { clock, len } of ranges) work.push({ start: Y.createID(client, clock), length: len, isMeant: true })
    // What its author did not mean only tells which elements are wholly meant (`known` below). An update can carry all
    // deletions its author ever knew (a sync): following each along all moves of its block cost the square of the
    // moves. So that waits until an element needs it.
    const later: typeof work = []
    for (let next = work.pop(); next; next = work.pop() ?? (elements.length > 0 ? later.pop() : undefined)) {
      const { start, length, isMeant } = next
      if (!isMeant && elements.length === 0) {
        later.push(next)
        continue
      }
      for (const trace of [...this.#within(start, length)]) {
        if (trace.relation !== 'is') continue
        const from = Math.max(start.clock, trace.clock)
        const count = Math.min(start.clock + length, trace.clock + trace.length) - from
        const id = moved(trace.to, from - trace.clock)
        const isGoing = isMeant && trace.text !== null && !Y.isDeleted(deletions, trace.text)
        const item = id.clock < Y.getState(store, id.client) ? Y.getItem(store, id) : null
        if (isGoing && item instanceof Y.Item && typeOf(item)) elements.push(item)
        else if (isGoing) gone.push({ id, length: count })
        meant.push({ ...id, length: count })
        work.push({ start: id, length: count, isMeant: isGoing })
      }
    }
    const remove = (ranges: DeleteSet) =>
      Y.iterateDeletedStructs(transaction, ranges, (struct) => {
        if (struct instanceof Y.Item) struct.delete(transaction)
      })
    remove(rangesOf(gone.map(({ id, length }) => ({ ...id, length }))))
    if (elements.length === 0) return
    const known = Y.mergeDeleteSets([rangesOf(meant)])
    for (const element of elements) if (!element.deleted && isOnlyOf(element, known)) element.delete(transaction)
  }

  /** Notes where the content of blocks is that a transaction wrote again. `known`: what its author meant to delete. */
  follow(transaction: Y.Transaction, known: DeleteSet): void {
    const wasThere = wasThereBefore(transaction, known)
    const blocks = new Set<AnyType>()
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      const type = struct instanceof Y.Item ? typeOf(struct) : null
      const block = type && blockAround(type)
      if (block) blocks.add(block)
    })
    if (blocks.size === 0) return
    this.trim()
    const written = [...blocks].some((block) => block._item!.deleted) ? blocksWrittenIn(transaction) : null
    const rest: AnyType[] = []
    for (const from of blocks) {
      const id = blockId(from)
      const to = from._item!.deleted ? (written?.get(id) ?? this.#homeOf(id)) : from
      if (!to || to === from) rest.push(from)
      if (!to) continue
      if (to !== from) this.#homes.set(id, to._item!.id)
      this.#followBlock(from, to, wasThere)
    }
    this.#followIntoLines(transaction, rest, (item) => item.deleted && wasThere(item))
  }

  /**
   * Notes where text is that went into another line: somebody joined two lines, or deleted from one into the next. The
   * end of the line that is gone is then what was written into the other one.
   */
  #followIntoLines(transaction: Y.Transaction, blocks: readonly AnyType[], wasTaken: Choice): void {
    const lines = blocks.length > 0 ? linesWrittenIn(transaction) : []
    if (lines.length === 0) return
    const found = new Map<WrittenLine, { content: AnyType; start: number }[]>()
    for (const block of blocks) {
      const { content } = partsOf(block, (item) => !item.deleted || wasTaken(item))
      const signs = content ? read(content, wasTaken).signs : ''
      if (!content || signs === '') continue
      const into = lines.flatMap((line) => {
        const end = line.element === content ? undefined : line.ends.find((one) => signs.endsWith(one))
        return end === undefined ? [] : [{ line, start: signs.length - end.length }]
      })
      if (into.length !== 1) continue
      const [{ line, start }] = into as [(typeof into)[number]]
      found.set(line, [...(found.get(line) ?? []), { content, start }])
    }
    for (const [{ element, from }, contents] of found) {
      if (contents.length !== 1) continue
      const [{ content, start }] = contents as [(typeof contents)[number]]
      this.#followContent(content, element, wasTaken, () => (at) => (at < start ? null : at - start + from))
    }
  }

  #homeOf(id: string): AnyType | null {
    return this.elementOf(this.#homes.get(id) ?? null)
  }

  /** Blocks that a transaction wrote although they are somewhere else already. */
  twinsIn(transaction: Y.Transaction): Twin[] {
    if (this.#homes.size === 0) return []
    return [...blocksWrittenIn(transaction)].flatMap(([id, copy]) => {
      const home = this.#homeOf(id)
      return home && home !== copy ? [{ id, home, copy }] : []
    })
  }

  /** Deletes the one of two that has nothing which the other one lacks. If both have, both stay. */
  mergeTwins(transaction: Y.Transaction, twins: readonly Twin[], own: OwnWords): void {
    for (const { id, home, copy } of twins) {
      if (home._item!.deleted || copy._item!.deleted) continue
      const [first, second] = [read(home, isThere).signs, read(copy, isThere).signs]
      if (isWithin(second, first, own.typedIn(copy)) && areAttributesWithin(copy, home)) deleteBlock(transaction, copy)
      else if (isWithin(first, second, own.typedIn(home)) && areAttributesWithin(home, copy)) {
        this.#homes.set(id, copy._item!.id)
        deleteBlock(transaction, home)
      }
    }
  }

  /** Notes where the content of elements is that a repair copied (see `repairBlocks`). */
  followCopies(transaction: Y.Transaction, copies: readonly Copy[]): void {
    if (copies.length === 0) return
    this.trim()
    const wasThere = wasThereBefore(transaction, transaction.deleteSet)
    for (const { from, to } of copies) {
      if (from._map.has('id')) {
        if (to._map.has('id') && blockId(to) === blockId(from)) this.#homes.set(blockId(from), to._item!.id)
        this.#followBlock(from, to, wasThere)
      } else {
        this.#followElement(from, to)
        this.#followContent(from, to, wasThere)
      }
    }
  }

  #followBlock(from: AnyType, to: AnyType, wasThere: Choice): void {
    this.#followElement(from, to)
    const before = partsOf(from, wasThere)
    const after = partsOf(to, isThere)
    if (before.group && after.group) this.#followElement(before.group, after.group)
    if (!before.content) return
    // Still there, perhaps beside another content that somebody wrote: only texts in it may have been replaced.
    const now = before.content._item!.deleted ? after.content : before.content
    if (now) this.#followElement(before.content, now)
    this.#followContent(before.content, now ?? before.content, wasThere)
  }

  /**
   * Only for an element that is gone, and to one that is there at that moment. So the ways from the old elements to the
   * new ones never go round in a circle, in which the server would look for a place forever.
   */
  #followElement(from: AnyType, to: AnyType): void {
    if (from === to || !from._item!.deleted) return
    this.add(from._item!.id, 1, to._item!.id)
    for (const [key, item] of from._map) {
      const now = to._map.get(key)
      if (now) this.add(item.lastId, 1, now.lastId)
    }
  }

  /** Follows everything in the two contents that is the same. */
  #followContent(from: AnyType, to: AnyType, wasThere: Choice, aligning = align): void {
    const before = read(from, wasThere)
    const after = read(to, isThere)
    const positionOf = aligning(before.signs, after.signs)
    const idAt = (at: number): Y.ID | null => {
      const now = positionOf(at)
      return now === null ? null : idOf(after.parts, now)
    }
    for (const { item, at, text } of before.parts) {
      if (!isGone(item)) continue
      const type = typeOf(item)
      for (let offset = 0; offset < item.length; ) {
        const to = idAt(at + offset)
        let length = 1
        if (to) {
          while (offset + length < item.length && isNext(to, length, idAt(at + offset + length))) length++
          if (type) this.#followElement(type, typeOf(Y.getItem(this.#doc.store, to) as Y.Item)!)
          else this.add(moved(item.id, offset), length, to, 'is', text)
        }
        offset += length
      }
    }
    // By the text they are in: a paragraph with many texts and many deleted letters would cost both numbers multiplied.
    const restsIn = Map.groupBy(before.rests, ({ item }) => parentOf(item))
    for (const { item, from: first, to: last } of before.texts) {
      if (!item.deleted) continue
      const near = (at: number) => (at >= first && at < last ? idAt(at) : null)
      for (const { item: rest, at } of restsIn.get(typeOf(item)!) ?? []) {
        const [left, right] = [near(at - 1), near(at)]
        if (left) this.add(rest.id, rest.length, left, 'after', item.id)
        else if (right) this.add(rest.id, rest.length, right, 'before', item.id)
        else if (first === last) this.#followEmpty(rest.id, rest.length, item, from, to)
      }
      if (first === last) this.#followEmpty(item.id, 1, item, from, to)
      else this.#followText(item, idAt(first), idAt(last - 1), last - first)
    }
  }

  /** An empty text: what comes for it belongs into the element around it, if that is the one given. */
  #followEmpty(id: Y.ID, length: number, text: Y.Item, from: AnyType, to: AnyType): void {
    if (parentOf(text) === from && to._item) this.add(id, length, to._item.id, 'in', text.id)
  }

  /** A whole text that is the same as another one now. */
  #followText(item: Y.Item, first: Y.ID | null, last: Y.ID | null, length: number): void {
    if (!first || !last) return
    const { store } = this.#doc
    const now = parentOf(Y.getItem(store, first) as Y.Item)
    if (now._length === length && now === parentOf(Y.getItem(store, last) as Y.Item))
      this.add(item.id, 1, now._item!.id)
  }
}

/** Whether everything in an element is in a set. */
function isOnlyOf(element: Y.Item, set: DeleteSet): boolean {
  const type = typeOf(element)
  const items = type ? [...type._map.values()] : []
  for (let item = type?._start ?? null; item; item = item.right) items.push(item)
  return items.every((item) => {
    if (item.deleted) return true
    for (let offset = 0; offset < item.length; offset++) if (!Y.isDeleted(set, moved(item.id, offset))) return false
    return isOnlyOf(item, set)
  })
}

const isNext = (id: Y.ID, by: number, next: Y.ID | null): boolean =>
  next !== null && next.client === id.client && next.clock === id.clock + by

type Choice = (item: Y.Item) => boolean
const isThere: Choice = (item) => !item.deleted
/** Chooses what was there before a transaction that just ended, as far as the author of the update knew. */
const wasThereBefore =
  ({ beforeState }: Y.Transaction, known: DeleteSet): Choice =>
  (item) =>
    !(item.content instanceof Y.ContentDeleted) &&
    item.id.clock < (beforeState.get(item.id.client) ?? 0) &&
    (!item.deleted || Y.isDeleted(known, item.id))

// The structure of a page: groups of blocks; a block is an element with an id, its content and perhaps a group. --------

function blockAround(type: AnyType): AnyType | null {
  for (let at: AnyType | null = type; at?._item; at = parentOf(at._item)) if (at._map.has('id')) return at
  return null
}

/** The id of a block, also of one that is being deleted. */
const blockId = (block: AnyType): string => String(block._map.get('id')?.content.getContent().at(-1))

const isBlockGroup = (type: AnyType | null): boolean => type instanceof Y.XmlElement && type.nodeName === 'blockGroup'
const isBlockContainer = (type: AnyType): boolean => type instanceof Y.XmlElement && type.nodeName === 'blockContainer'

function partsOf(block: AnyType, isIn: Choice): { content?: AnyType; group?: AnyType } {
  const parts: { content?: AnyType; group?: AnyType } = {}
  for (let item = block._start; item; item = item.right) {
    const type = typeOf(item)
    if (!(type instanceof Y.XmlElement) || !isIn(item) || type._map.has('id')) continue
    parts[isBlockGroup(type) ? 'group' : 'content'] ??= type
  }
  return parts
}

const typeIn = ({ content }: Stray): AnyType | null => (content instanceof Y.ContentType ? content.type : null)
const lastOf = (type: AnyType): Y.Item | null => {
  let item = type._start
  while (item?.right) item = item.right
  return item
}
/**
 * The element itself, or if it can hold no text (somebody made an image of an empty line in which somebody else started
 * to write) a new line next to it. The block has two contents then, and the repair gives the line a block of its own.
 */
function withText(element: AnyType): AnyType {
  const block = element._item && parentOf(element._item)
  if (!(element instanceof Y.XmlElement && block instanceof Y.XmlElement)) return element
  if (!isBlockContainer(block) || !isWithoutText(element.nodeName)) return element
  const line = new Y.XmlElement('paragraph')
  block.insertAfter(element, [line])
  return line
}

/** The part of a block that a stray would be the second one of: its content or its group. */
function partOf(stray: Stray, block: AnyType): AnyType | null {
  const type = typeIn(stray)
  if (!type || !isBlockContainer(block)) return null
  const { content: own, group } = partsOf(block, isThere)
  return (isBlockGroup(type) ? group : own) ?? null
}

/** The blocks that a transaction wrote, by their id. */
function blocksWrittenIn({ doc, beforeState, afterState }: Y.Transaction): Map<string, AnyType> {
  const blocks = new Map<string, AnyType>()
  for (const struct of structsSince(doc, beforeState, afterState)) {
    if (!(struct instanceof Y.Item) || struct.deleted) continue
    const type = typeOf(struct)
    if (type?._map.has('id')) blocks.set(blockId(type), type)
  }
  return blocks
}

/** No group may stay without blocks. Columns and the page itself need theirs, so there the last block stays. */
function deleteBlock(transaction: Y.Transaction, block: AnyType): void {
  const group = parentOf(block._item!)
  if (group._length > 1) block._item!.delete(transaction)
  else if (isBlockGroup(group) && blockAround(group)) group._item!.delete(transaction)
}

/** The content of a block as a string with one sign for each character and for the start and end of each element. */
interface Reading {
  signs: string
  parts: { item: Y.Item; at: number; text: Y.ID | null }[]
  texts: { item: Y.Item; from: number; to: number }[]
  /** What is not part of it but can be the neighbour of something in a text: deleted characters, starts of styles. */
  rests: { item: Y.Item; at: number }[]
}

const END = '\u0003'
const OTHER = '\u0001'
/** The sign for the start of an element, another one for each kind. */
const starts = new Map<string, string>()
function startOf(type: AnyType): string {
  const { nodeName } = type as Y.XmlElement
  const sign = starts.get(nodeName) ?? String.fromCharCode(0xe000 + starts.size)
  starts.set(nodeName, sign)
  return sign
}

/**
 * Where the signs of one string are in another one. What the two have in common at the start and at the end is the
 * same, and so is the rest between if it is there exactly once.
 */
function align(before: string, after: string): (at: number) => number | null {
  const shorter = Math.min(before.length, after.length)
  let start = 0
  while (start < shorter && before[start] === after[start]) start++
  let end = 0
  while (end < shorter - start && before.at(-1 - end) === after.at(-1 - end)) end++
  // A common start or end that cuts a word of the text before in two is a coincidence: an agent that rewrote "one 16q"
  // as "by agent 31q" did not keep the "q". Following it put late words at the wrong place and deleted the agent's.
  const cuts = (at: number) => isWordSign(before[at - 1]) && isWordSign(before[at])
  if (start < before.length) while (start > 0 && cuts(start)) start--
  if (end < before.length) while (end > 0 && cuts(before.length - end)) end--
  const rest = before.slice(start, before.length - end)
  const within = after.slice(start, after.length - end)
  const found = rest === '' ? -1 : within.indexOf(rest)
  // Not `lastIndexOf`: it compares naively and takes seconds for long texts with many near matches.
  const shift = found !== -1 && within.indexOf(rest, found + 1) === -1 ? found : null
  return (at) => {
    if (at < start) return at
    if (at >= before.length - end) return at + after.length - before.length
    return shift === null ? null : at + shift
  }
}

const isWordSign = (sign: string | undefined): boolean => sign !== undefined && /[\p{L}\p{N}_]/u.test(sign)

function read(type: AnyType, isIn: Choice): Reading {
  const reading: Reading = { signs: '', parts: [], texts: [], rests: [] }
  const walk = (parent: AnyType) => {
    const text = parent instanceof Y.XmlText && parent._item ? parent._item.id : null
    for (let item = parent._start; item; item = item.right) {
      const at = reading.signs.length
      if (!isIn(item) || !item.countable) {
        if (item.content instanceof Y.ContentDeleted || isIn(item)) reading.rests.push({ item, at })
        continue
      }
      const inner = typeOf(item)
      if (inner instanceof Y.XmlText) {
        walk(inner)
        reading.texts.push({ item, from: at, to: reading.signs.length })
        continue
      }
      reading.parts.push({ item, at, text })
      if (!inner)
        reading.signs += item.content instanceof Y.ContentString ? item.content.str : OTHER.repeat(item.length)
      else {
        reading.signs += startOf(inner)
        walk(inner)
        reading.signs += END
      }
    }
  }
  walk(type)
  return reading
}

function idOf(parts: Reading['parts'], at: number): Y.ID | null {
  let low = 0
  let high = parts.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (parts[middle]!.at <= at) low = middle + 1
    else high = middle
  }
  const part = parts[low - 1]
  return part && at < part.at + part.item.length ? moved(part.item.id, at - part.at) : null
}

/** What a change wrote into a text, in one piece. */
interface WrittenLine {
  element: AnyType
  /**
   * What was written and the rest of the line, and only what was written: if the line ends with the same letters as
   * before, an editor keeps those and writes what is before them.
   */
  ends: string[]
  /** Where it starts in the element. */
  from: number
}

/** More lines than anybody writes when joining two: then it was another kind of change. */
const MOST_LINES = 20

function linesWrittenIn(transaction: Y.Transaction): WrittenLine[] {
  const { doc, beforeState, afterState } = transaction
  const elements = new Set<AnyType>()
  for (const struct of structsSince(doc, beforeState, afterState)) {
    if (!(struct instanceof Y.Item) || struct.deleted || !(struct.content instanceof Y.ContentString)) continue
    const text = parentOf(struct)
    if (text._item) elements.add(parentOf(text._item))
    if (elements.size > MOST_LINES) return []
  }
  return [...elements].flatMap((element) => {
    const { signs, parts } = read(element, isThere)
    const isNew = ({ item }: (typeof parts)[number]) => item.id.clock >= (beforeState.get(item.id.client) ?? 0)
    const first = parts.findIndex(isNew)
    const last = parts.findLastIndex(isNew)
    if (first === -1 || !parts.slice(first, last + 1).every(isNew)) return []
    const from = parts[first]!.at
    return [{ element, ends: [signs.slice(from), signs.slice(from, parts[last + 1]?.at)], from }]
  })
}

// What an update does --------------------------------------------------------------------------------------------------

function* structsSince(doc: Y.Doc, before: Map<number, number>, after: Map<number, number>): Generator<Y.Item | Y.GC> {
  for (const [client, clock] of after) {
    const known = before.get(client) ?? 0
    if (clock === known) continue
    const structs = doc.store.clients.get(client)!
    for (let at = Y.findIndexSS(structs, known); at < structs.length; at++) yield structs[at]!
  }
}

function deletesElements(transaction: Y.Transaction): boolean {
  let isFound = false
  if (transaction.deleteSet.clients.size > 0)
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      isFound ||= struct instanceof Y.Item && struct.content instanceof Y.ContentType
    })
  return isFound
}

/** Who brought something that is deleted already, and everything they wrote in the same update. */
function deletedOnArrival({ doc, beforeState, afterState }: Y.Transaction): Written[] {
  const clients = new Set<number>()
  for (const { id, deleted } of structsSince(doc, beforeState, afterState)) if (deleted) clients.add(id.client)
  return [...clients].map((client) => ({ client, from: beforeState.get(client) ?? 0, to: afterState.get(client)! }))
}

const writersIn = ({ beforeState, afterState }: Y.Transaction): number[] =>
  [...afterState].flatMap(([client, clock]) => (clock > (beforeState.get(client) ?? 0) ? [client] : []))

/** What an update brought for elements that are gone. Yjs forgets its content, so it is read from the update. */
function lateIn({ doc, beforeState }: Y.Transaction, { structs, ds }: ReturnType<typeof Y.decodeUpdate>): Stray[] {
  return structs.flatMap((struct) => {
    if (!(struct instanceof Y.Item)) return []
    const { client, clock } = struct.id
    const known = Math.max(0, (beforeState.get(client) ?? 0) - clock)
    if (known >= struct.length || clock + known >= Y.getState(doc.store, client)) return []
    const now = Y.getItem(doc.store, moved(struct.id, known)) as Y.Item | Y.GC
    if (now instanceof Y.Item && !isGone(now)) return []
    const parent = struct.parent as unknown
    const content = known > 0 ? struct.content.splice(known) : struct.content
    return [
      {
        id: moved(struct.id, known),
        length: struct.length - known,
        origin: known > 0 ? moved(struct.id, known - 1) : struct.origin,
        rightOrigin: struct.rightOrigin,
        parent: parent instanceof Y.ID ? parent : null,
        key: struct.parentSub,
        // Deleted by its own author. It still tells where the rest belongs.
        content: Y.isDeleted(ds, struct.id) ? new Y.ContentDeleted(struct.length - known) : content,
        isLate: true,
      },
    ]
  })
}

/** What an update took away with the element around it, although its author had not seen it. */
function unseenIn(transaction: Y.Transaction, known: DeleteSet): Stray[] {
  const strays: Stray[] = []
  Y.iterateDeletedStructs(transaction, without(transaction.deleteSet, known), (struct) => {
    if (!(struct instanceof Y.Item) || !isGone(struct)) return
    // The update itself brought it: see `lateIn`.
    if (struct.id.clock >= (transaction.beforeState.get(struct.id.client) ?? 0)) return
    strays.push({
      id: struct.id,
      length: struct.length,
      origin: struct.origin,
      rightOrigin: struct.rightOrigin,
      parent: parentOf(struct)._item!.id,
      key: struct.parentSub,
      content: struct.content.copy(),
      isLate: false,
    })
  })
  return strays
}

/**
 * What others typed into a block that somebody had moved, when the move is undone: the block is back as it was before.
 * Nobody meant to delete those words. An undo takes away what the same client wrote and writes the block again.
 */
function leftBehind(transaction: Y.Transaction, known: DeleteSet, writers: readonly number[]): DeleteSet {
  const written = blocksWrittenIn(transaction)
  const wasThere = wasThereBefore(transaction, known)
  const left: Parameters<typeof rangesOf>[0][number][] = []
  const leave = ({ id: { client, clock }, length }: Y.Item, from = 0, count = length) => {
    if (!writers.includes(client)) left.push({ client, clock: clock + from, length: count })
  }
  Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
    const from = struct instanceof Y.Item && writers.includes(struct.id.client) ? typeOf(struct) : null
    const to = from?._map.has('id') ? written.get(blockId(from)) : undefined
    const before = from && to && partsOf(from, wasThere).content
    const after = to && partsOf(to, isThere).content
    if (!before || !after) return
    const { signs, parts } = read(before, wasThere)
    const now = read(after, isThere).signs
    if (isWithin(signs, now)) return
    const positionOf = align(signs, now)
    for (const { item, at } of parts) {
      const type = typeOf(item)
      if (type && positionOf(at) === null) for (const attribute of type._map.values()) leave(attribute)
      for (let offset = 0; offset < item.length; offset++) if (positionOf(at + offset) === null) leave(item, offset, 1)
    }
  })
  return rangesOf(left)
}

function rangesOf(ranges: readonly { client: number; clock: number; length: number }[]): DeleteSet {
  const set = Y.createDeleteSet()
  for (const { client, clock, length } of ranges) {
    const list = set.clients.get(client) ?? []
    list.push({ clock, len: length })
    set.clients.set(client, list)
  }
  return set
}

/** What one set deletes and the other one does not. */
function without(set: DeleteSet, other: DeleteSet): DeleteSet {
  const rest: Parameters<typeof rangesOf>[0][number][] = []
  for (const [client, ranges] of set.clients) {
    const known = [...(other.clients.get(client) ?? [])].sort((a, b) => a.clock - b.clock)
    let at = 0
    for (const { clock, len } of ranges) {
      let from = clock
      while (at < known.length && known[at]!.clock + known[at]!.len <= from) at++
      for (let next = at; from < clock + len; next++) {
        const end = Math.min(clock + len, known[next]?.clock ?? Number.POSITIVE_INFINITY)
        if (end > from) rest.push({ client, clock: from, length: end - from })
        from = next < known.length ? Math.max(from, known[next]!.clock + known[next]!.len) : clock + len
      }
    }
  }
  return rangesOf(rest)
}

export interface ApplyOptions {
  /** Origin of what has to be written in addition, which is a change of its own. */
  placing?: unknown
  /** The update is what another process stored. */
  isStored?: boolean
  /** The update is what somebody just did, not all that a browser did while it had no connection. */
  isStep?: boolean
}

export interface Applied {
  /** What has no place on the page. */
  strays: Stray[]
  /** The Yjs clients that wrote something new. */
  clients: number[]
}

/** Applies updates to one document and finds places for strays. Remembers where moved text is. */
/** More updates with text that is deleted already than come from browsers that were away for a moment. */
const MAX_MIXED = 1000

export class Rescue {
  readonly #doc: Y.Doc
  readonly #traces: Traces
  /** See `OwnWords`. */
  #mixed: Written[] = []

  constructor(doc: Y.Doc) {
    this.#doc = doc
    this.#traces = new Traces(doc, true)
    // What is put back goes before what its author typed at the same place since (see `client-ids.ts`).
    if (!isServerClientId(doc.clientID)) doc.clientID = serverClientId()
  }

  /** For what people normally type, this costs nothing but a look at the new items. */
  apply(update: Uint8Array, origin: unknown, options: ApplyOptions = {}): Applied {
    const { placing = origin, isStored = false, isStep = false } = options
    let clients: number[] = []
    let strays: Stray[] = []
    // Blocks that the update, or what is written for it here, may have left in a shape the schema does not allow.
    const suspects = new Set<Y.XmlElement>()
    const suspect = (transaction: Y.Transaction) => {
      for (const element of suspectsIn(transaction)) suspects.add(element)
    }
    this.#doc.on('afterTransaction', suspect)
    try {
      this.#applyAndPlace(update, origin, placing, isStored, isStep, (found) => {
        clients = found.clients
        strays = found.strays
      })
    } finally {
      this.#doc.off('afterTransaction', suspect)
    }
    this.repair(suspects, placing)
    return { strays, clients }
  }

  /**
   * Repairs blocks left in a shape the schema does not allow (`repairBlocks`). What arrives late for a part it moved
   * follows it, as for a block that a person moved.
   */
  repair(suspects: Iterable<Y.XmlElement>, origin: unknown): void {
    const copies: Copy[] = []
    this.#watching(
      (transaction) => {
        this.#traces.follow(transaction, transaction.deleteSet)
        this.#traces.followCopies(transaction, copies)
      },
      () => repairBlocks(this.#doc, suspects, origin, copies, this.#ownWords()),
    )
  }

  #ownWords(): OwnWords {
    return new OwnWords(this.#traces.all, this.#mixed)
  }

  /** Repairs a whole page, for one that was just loaded. */
  repairAll(fragment: Y.XmlFragment, origin: unknown): void {
    this.repair(allSuspects(fragment), origin)
  }

  #applyAndPlace(
    update: Uint8Array,
    origin: unknown,
    placing: unknown,
    isStored: boolean,
    isStep: boolean,
    done: (applied: Applied) => void,
  ): void {
    let clients: number[] = []
    let strays: Stray[] = []
    let twins: Twin[] = []
    let known: DeleteSet | null = null
    const look = (transaction: Y.Transaction) => {
      clients = writersIn(transaction)
      const isTaking = deletesElements(transaction)
      const mixed = deletedOnArrival(transaction)
      const isLate = mixed.length > 0
      if (isLate) this.#mixed = [...this.#mixed, ...mixed].slice(-MAX_MIXED)
      if (!isTaking && !isLate && this.#traces.isEmpty) return
      const decoded = Y.decodeUpdate(update)
      known = decoded.ds
      if (!isStored) twins = this.#traces.twinsIn(transaction)
      if (isLate) strays = lateIn(transaction, decoded)
      if (!isTaking) return
      if (isStep) known = without(known, leftBehind(transaction, known, clients))
      strays.push(...unseenIn(transaction, known))
      this.#traces.follow(transaction, known)
    }
    this.#watching(look, () => Y.applyUpdate(this.#doc, update, origin))
    const deletions = known as DeleteSet | null
    if (strays.length > 0 || (deletions && deletions.clients.size > 0))
      this.#watching(
        (transaction) => twins.push(...this.#traces.twinsIn(transaction)),
        () =>
          this.#doc.transact((transaction) => {
            strays = this.#traces.place(transaction, strays)
            if (deletions) this.#traces.remove(transaction, deletions)
          }, placing),
      )
    if (twins.length > 0)
      this.#watching(
        (transaction) => this.#traces.follow(transaction, transaction.deleteSet),
        () =>
          this.#doc.transact((transaction) => this.#traces.mergeTwins(transaction, twins, this.#ownWords()), placing),
      )
    done({ strays, clients })
  }

  /** `look` sees what `act` deletes before Yjs forgets it. */
  #watching(look: (transaction: Y.Transaction) => unknown, act: () => void): void {
    this.#doc.on('afterTransaction', look)
    try {
      act()
    } finally {
      this.#doc.off('afterTransaction', look)
    }
  }
}

export interface PackedWords {
  update: Uint8Array
  traces: TracesByClient
  runs: number
}

/** Words without a place, put together again from what came in several updates. */
export class LostWords {
  readonly #doc = new Y.Doc()
  readonly #traces = new Traces(this.#doc, false)
  #runs = 0

  constructor(packed?: PackedWords) {
    if (!packed) return
    Y.applyUpdate(this.#doc, packed.update)
    for (const [client, { list }] of packed.traces)
      for (const { clock, length, to, relation, text } of list)
        this.#traces.add(Y.createID(client, clock), length, to, relation, text)
    this.#runs = packed.runs
  }

  /** For another thread, where more can be added. */
  pack(): PackedWords {
    return { update: Y.encodeStateAsUpdate(this.#doc), traces: this.#traces.all, runs: this.#runs }
  }

  /** Whether one of the strays goes on with what its author wrote here. */
  isContinuedBy(strays: readonly Stray[]): boolean {
    return strays.some((stray) => this.#traces.adjoins(stray))
  }

  add(strays: readonly Stray[]): void {
    this.#doc.transact((transaction) => {
      let rest = this.#traces.place(transaction, strays)
      while (rest.length > 0) {
        const stray = rest[0]!
        // What was next to it is unknown, but perhaps not the text that it was in.
        const parent = this.#traces.elementOf(stray.parent) ?? (this.#doc.get(`run ${this.#runs++}`) as AnyType)
        this.#traces.write(transaction, stray, {
          parent,
          left: lastOf(parent),
          right: null,
          key: stray.key,
          text: null,
        })
        rest = this.#traces.place(transaction, rest.slice(1))
      }
    })
  }

  /** One line for each place in which somebody wrote. */
  get text(): string {
    return [...this.#doc.share.values()]
      .map((run) => textIn(run).trim())
      .filter((text) => text !== '')
      .join('\n')
  }
}

/** What somebody wrote or chose that is in attributes, not in a text: a formula, a file, a link, a caption. */
function wordsInAttributes(type: AnyType): string {
  const valueAt = (name: string): unknown => {
    const item = type._map.get(name)
    return item && !item.deleted ? item.content.getContent().at(-1) : null
  }
  const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''
  const names = ['source', 'name', 'title'].map(valueAt).filter(isText)
  return [...(names.length > 0 ? names : [valueAt('url')]), valueAt('caption')].filter(isText).join(' ')
}

function textIn(type: AnyType): string {
  let text = wordsInAttributes(type)
  for (let item = type._start; item; item = item.right) {
    if (item.deleted) continue
    if (item.content instanceof Y.ContentString) text += item.content.str
    const inner = typeOf(item)
    if (!inner) continue
    const within = textIn(inner)
    const isLine = inner instanceof Y.XmlElement && within !== ''
    text += isLine ? `${text === '' || text.endsWith('\n') ? '' : '\n'}${within}\n` : within
  }
  return text
}

export interface Fitted {
  /** What `update` has to do with the state, including what was newly written to rescue words. */
  update: Uint8Array
  /** Words that have no place any more, by the Yjs client that wrote them. */
  lost: { client: number; words: PackedWords }[]
}

/** Fits an update to a document that has changed since the update was computed. */
export function fit(state: Uint8Array, update: Uint8Array): Fitted {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, state)
  const { strays } = new Rescue(doc).apply(update, null)
  const lost = [...Map.groupBy(strays, ({ id }) => id.client)].flatMap(([client, theirs]) => {
    const words = new LostWords()
    words.add(theirs)
    return words.text === '' ? [] : [{ client, words: words.pack() }]
  })
  return { update: Y.encodeStateAsUpdate(doc, Y.encodeStateVectorFromUpdate(state)), lost }
}
