import * as Y from 'yjs'
import { newId } from '../core/ids.ts'
import { OwnWords } from './own-words.ts'
import { areAttributesWithin, isWithin } from './within.ts'

/**
 * Repairs blocks that changes made at the same moment left in a shape the schema does not allow. Only the server does
 * this, right after the update that made the shape (`Rescue.apply`) and when it loads a stored page: one process
 * decides, so two deciders can never each delete the copy the other one kept. Browsers show such a block as well as
 * they can until the repair arrives and never write a repair themselves (`apps/web/src/editor/collab/fitNodes.ts`).
 *
 * Yjs merges two changes of the same block into a shape neither person made:
 * - Changing the type of a block writes a new content element; done by two people, the block has two contents.
 * - Nesting a block below another one writes a new group into that block; done by two people, it has two groups.
 * - Removing one column each of three, or the last block of a nested group or a column, leaves too little.
 *
 * The rules, for one decider. Text is never dropped unless the same words stay on the page (`within.ts`):
 * - Contents: one of two goes if what is in it is within the other one, which stays where it is. If both have something
 *   of their own, the first stays and the other one becomes a block of its own right after.
 * - Groups: the first stays. A block of another group goes there to the end; if the first group has a block with the
 *   same id, the one with less text goes if its text is within the other one, otherwise both stay.
 * - A block without content gets an empty paragraph, a table without rows becomes an empty paragraph, a table cell
 *   without paragraph gets an empty one.
 * - An empty nested group goes; the page's own group gets an empty block.
 * - An empty column goes; a column list with one column is replaced by the column's blocks, one without columns goes.
 */

// biome-ignore lint/suspicious/noExplicitAny: the event type of a Yjs type is of no interest here.
type AnyType = Y.AbstractType<any>

const CONTAINER = 'blockContainer'
const GROUP = 'blockGroup'
const COLUMN_LIST = 'columnList'
const COLUMN = 'column'
const TABLE = 'table'
const CELLS = new Set(['tableCell', 'tableHeader'])
/** The elements whose children the rules look at. */
const WATCHED = new Set([CONTAINER, GROUP, COLUMN_LIST, COLUMN, TABLE, ...CELLS])

/** What a repair wrote in place of something it deleted, so that what arrives late for the old one follows. */
export interface Copy {
  from: Y.XmlElement
  to: Y.XmlElement
}

const isElement = (type: unknown, name?: string): type is Y.XmlElement =>
  type instanceof Y.XmlElement && (name === undefined || type.nodeName === name)
const isWatched = (type: unknown): type is Y.XmlElement => isElement(type) && WATCHED.has(type.nodeName)

/**
 * The elements a transaction may have left in a shape the schema does not allow: those whose children changed, and all
 * that it wrote. For a key press that is one text, so this costs next to nothing.
 */
export function suspectsIn(transaction: Y.Transaction): Set<Y.XmlElement> {
  const suspects = new Set<Y.XmlElement>()
  for (const type of transaction.changed.keys()) if (isWatched(type)) suspects.add(type)
  const { doc, beforeState, afterState } = transaction
  for (const [client, clock] of afterState) {
    const known = beforeState.get(client) ?? 0
    if (clock === known) continue
    const structs = doc.store.clients.get(client)!
    for (let at = Y.findIndexSS(structs, known); at < structs.length; at++) {
      const struct = structs[at]!
      if (!(struct instanceof Y.Item) || struct.deleted || !(struct.content instanceof Y.ContentType)) continue
      if (isWatched(struct.parent)) suspects.add(struct.parent)
      if (isWatched(struct.content.type)) suspects.add(struct.content.type)
    }
  }
  return suspects
}

/** Every element of a document that the rules look at, for a page that was loaded. */
export function allSuspects(fragment: Y.XmlFragment): Set<Y.XmlElement> {
  const suspects = new Set<Y.XmlElement>()
  for (const element of fragment.createTreeWalker((type) => isWatched(type))) suspects.add(element as Y.XmlElement)
  return suspects
}

/**
 * Repairs the suspects, in one transaction with the given origin. Changes nothing in a document the schema allows.
 * Notes what it copied in `copies`, for `Rescue` to follow: they are there when the transaction ends. `own` knows which
 * words somebody typed and which were only copied.
 */
export function repairBlocks(
  doc: Y.Doc,
  suspects: Iterable<Y.XmlElement>,
  origin: unknown,
  copies: Copy[] = [],
  own = new OwnWords(),
): Copy[] {
  // Whether it needs a repair first: that is cheap, while finding out whether it is deleted walks up to the page.
  const broken = [...suspects].filter((element) => needsRepair(element) && !isDeleted(element))
  if (broken.length === 0) return copies
  doc.transact((transaction) => {
    const repair = new Repair(transaction, copies, own)
    for (const element of broken) repair.enqueue(element)
    repair.run()
  }, origin)
  return copies
}

/** One repair of a document, in one transaction. Each element is looked at once for each time it may have changed. */
class Repair {
  readonly transaction: Y.Transaction
  readonly copies: Copy[]
  readonly #own: OwnWords
  readonly #queue: Y.XmlElement[] = []
  #next = 0
  readonly #queued = new Set<Y.XmlElement>()
  /** Blocks and parts this repair wrote as copies: they may carry a broken shape along, see `run`. */
  #written: Y.XmlElement[] = []
  /** Signs of the elements one repair compares, read once each. */
  readonly #readings = new Map<Y.XmlElement, string>()

  constructor(transaction: Y.Transaction, copies: Copy[], own: OwnWords) {
    this.transaction = transaction
    this.copies = copies
    this.#own = own
  }

  enqueue(element: Y.XmlElement): void {
    if (this.#queued.has(element)) return
    this.#queued.add(element)
    this.#queue.push(element)
  }

  /** Notes a copy that the repair wrote. */
  wrote(element: Y.XmlElement): Y.XmlElement {
    this.#written.push(element)
    return element
  }

  run(): void {
    for (;;) {
      while (this.#next < this.#queue.length) {
        const element = this.#queue[this.#next++]!
        this.#queued.delete(element)
        if (!needsRepair(element) || isDeleted(element)) continue
        // Each repair can leave the element around it too small (a column list with one column): that comes next.
        const parent = repair(element, this)
        // What it compared may be repaired itself next.
        this.#readings.clear()
        if (parent && isWatched(parent)) this.enqueue(parent)
      }
      // A copy has the shape of what it copied. If that was broken and waited in the queue, the original is deleted
      // now and would be skipped: the copies are looked at instead, until nothing written needs a repair.
      const written = this.#written
      if (written.length === 0) return
      this.#written = []
      for (const root of written) {
        if (isDeleted(root)) continue
        if (isWatched(root) && needsRepair(root)) this.enqueue(root)
        for (const inner of root.createTreeWalker((type) => isWatched(type)))
          if (needsRepair(inner as Y.XmlElement)) this.enqueue(inner as Y.XmlElement)
      }
    }
  }

  /**
   * Whether an element has nothing that the other one lacks. The signs of each element are read once; attributes are
   * compared only for texts that are within, which costs no more than the copy that is checked.
   */
  isIn(small: Y.XmlElement, large: Y.XmlElement): boolean {
    const isTyped = this.#own.typedIn(small)
    return isWithin(this.#signs(small), this.#signs(large), isTyped) && areAttributesWithin(small, large)
  }

  #signs(element: Y.XmlElement): string {
    let signs = this.#readings.get(element)
    if (signs === undefined) {
      signs = signsOf(element)
      this.#readings.set(element, signs)
    }
    return signs
  }
}

const partsOf = (element: Y.XmlElement): Y.XmlElement[] =>
  element.toArray().filter((part): part is Y.XmlElement => part instanceof Y.XmlElement)

/** Whether an element or one around it is deleted. */
function isDeleted(type: AnyType): boolean {
  for (let item = type._item; item; item = (item.parent as AnyType)._item) if (item.deleted) return true
  return false
}

const isNested = (group: Y.XmlElement): boolean => isElement(group.parent, CONTAINER)

function needsRepair(element: Y.XmlElement): boolean {
  switch (element.nodeName) {
    case CONTAINER: {
      const parts = partsOf(element)
      const groups = parts.filter((part) => part.nodeName === GROUP).length
      const contents = parts.length - groups
      return contents !== 1 || groups > 1 || (parts[0]?.nodeName === GROUP && contents > 0)
    }
    case GROUP:
    case COLUMN:
    case TABLE:
      return !hasParts(element, 1)
    case COLUMN_LIST:
      return !hasParts(element, 2)
    default:
      return CELLS.has(element.nodeName) && !hasParts(element, 1)
  }
}

/** Whether an element has at least `count` elements in it; stops looking there, a group can be long. */
function hasParts(element: Y.XmlElement, count: number): boolean {
  let found = 0
  for (let item = element._start; item && found < count; item = item.right)
    if (!item.deleted && item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement) found++
  return found >= count
}

/** Repairs one element. Returns the element around it if that may need a repair now. */
function repair(element: Y.XmlElement, work: Repair): AnyType | null {
  const parent = element.parent as AnyType
  switch (element.nodeName) {
    case CONTAINER:
      repairContainer(element, work)
      return null
    case GROUP:
      if (isNested(element)) deleteElement(work, element)
      else element.insert(0, [emptyBlock()])
      return parent
    case COLUMN:
      deleteElement(work, element)
      return parent
    case COLUMN_LIST:
      unwrapColumns(element, work)
      return parent
    case TABLE:
      replaceContent(work, parent as Y.XmlElement, element, paragraph())
      return null
    default:
      element.insert(0, [new Y.XmlElement('tableParagraph')])
      return null
  }
}

function repairContainer(block: Y.XmlElement, work: Repair): void {
  const { copies } = work
  const parts = partsOf(block)
  const groups = parts.filter((part) => part.nodeName === GROUP)
  const contents = parts.filter((part) => part.nodeName !== GROUP)
  let content = contents[0]
  if (!content) block.insert(0, [paragraph()])
  let after = block
  for (const other of contents.slice(1)) {
    if (work.isIn(other, content!)) {
      copies.push({ from: other, to: content! })
      deleteElement(work, other)
    } else if (work.isIn(content!, other)) {
      // The same with more in it, for example the letter somebody typed before changing the type: not a second block.
      copies.push({ from: content!, to: other })
      deleteElement(work, content!)
      content = other
    } else {
      // Its own block right after, in the group or column around.
      const copy = new Y.XmlElement(CONTAINER)
      copy.setAttribute('id', newId())
      const moved = other.clone()
      copy.insert(0, [moved])
      ;(block.parent as Y.XmlElement).insertAfter(after, [copy])
      after = work.wrote(copy)
      copies.push({ from: other, to: moved })
      deleteElement(work, other)
    }
  }
  if (content && block.get(0) !== content) {
    // The content comes first. It moves in front; what is typed into the old one late follows it.
    const moved = content.clone()
    block.insert(0, [moved])
    copies.push({ from: content, to: work.wrote(moved) })
    deleteElement(work, content)
  }
  const [group, ...otherGroups] = groups
  for (const other of otherGroups) mergeGroup(group!, other, work)
}

/** Moves the blocks of one group into another one and deletes it. */
function mergeGroup(group: Y.XmlElement, other: Y.XmlElement, work: Repair): void {
  const { copies } = work
  const kept = partsOf(group)
  // The blocks of the group by id, and its last one: looked up once, not once for each moved block.
  const byId = new Map<unknown, Y.XmlElement>()
  for (const block of kept) if (!byId.has(block.getAttribute('id'))) byId.set(block.getAttribute('id'), block)
  let last = kept.at(-1) ?? null
  for (const nested of partsOf(other)) {
    const id = nested.getAttribute('id')
    const twin = byId.get(id)
    if (twin && work.isIn(nested, twin)) {
      copies.push({ from: nested, to: twin })
      continue
    }
    const copy = work.wrote(nested.clone())
    if (twin && work.isIn(twin, nested)) {
      // The same block with more in it takes the place of the one there.
      group.insertAfter(twin, [copy])
      if (last === twin) last = copy
      byId.set(id, copy)
      copies.push({ from: twin, to: copy })
      deleteElement(work, twin)
    } else {
      // Two blocks with the same id would be one block for the editor: the moved one gets a new one.
      if (twin) copy.setAttribute('id', newId())
      else byId.set(id, copy)
      group.insertAfter(last, [copy])
      last = copy
    }
    copies.push({ from: nested, to: copy })
  }
  deleteElement(work, other)
}

/** Puts the blocks of the only column where the column list is, or deletes a list without columns. */
function unwrapColumns(list: Y.XmlElement, work: Repair): void {
  const [column] = partsOf(list)
  const blocks = column ? partsOf(column).map((block) => work.wrote(block.clone())) : []
  if (blocks.length > 0) (list.parent as Y.XmlElement).insertAfter(list, blocks)
  deleteElement(work, list)
}

function replaceContent(work: Repair, block: Y.XmlElement, content: Y.XmlElement, by: Y.XmlElement): void {
  block.insertAfter(content, [by])
  deleteElement(work, content)
}

const paragraph = (): Y.XmlElement => new Y.XmlElement('paragraph')

function emptyBlock(): Y.XmlElement {
  const block = new Y.XmlElement(CONTAINER)
  block.setAttribute('id', newId())
  block.insert(0, [paragraph()])
  return block
}

/** Without looking for its index, which costs as much as the elements before it. */
const deleteElement = ({ transaction }: Repair, type: Y.XmlElement): void => {
  if (type._item && !type._item.deleted) type._item.delete(transaction)
}

const OTHER = '\u0001'
const START = '\u0002'
const END = '\u0003'

/** The text of an element, with a sign for anything that is not text and for the start and end of each element. */
function signsOf(type: AnyType): string {
  let signs = ''
  for (let item = type._start; item; item = item.right) {
    if (item.deleted || !item.countable) continue
    if (item.content instanceof Y.ContentString) signs += item.content.str
    else if (item.content instanceof Y.ContentType) {
      const inner = item.content.type
      signs += inner instanceof Y.XmlText ? signsOf(inner) : START + signsOf(inner) + END
    } else signs += OTHER.repeat(item.length)
  }
  return signs
}
