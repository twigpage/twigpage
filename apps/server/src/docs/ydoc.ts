import { createHash, randomUUID } from 'node:crypto'
import {
  BlockNoteEditor,
  blockToNode,
  createExtension,
  docToBlocks,
  type insertBlocks,
  nodeToBlock,
  removeAndInsertBlocks,
  updateBlock,
} from '@blocknote/core'
import { CommentMark } from '@blocknote/core/comments'
import {
  type BlockOperation,
  COLORS,
  findUnsafeUrls,
  MAX_BLOCK_DEPTH,
  MAX_PAGE_BLOCKS,
  nestingDepth,
  type Outline,
} from '@twigpage/schema/api'
import {
  createTwigpageSchema,
  DOC_FRAGMENT,
  EDITOR_SCHEMA_OPTIONS,
  parseFileRef,
  type TwigpageBlock,
  type TwigpagePartialBlock,
  type WriteMeta,
  writeBlock,
} from '@twigpage/schema/editor'
import { blocksToText } from '@twigpage/schema/markdown'
import { Fragment, type Mark, type Node as PmNode, type Schema } from 'prosemirror-model'
import { Transform } from 'prosemirror-transform'
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from 'y-prosemirror'
import * as Y from 'yjs'
import { bad, DocError } from './errors.ts'
import {
  cellAt,
  cellMarkdown,
  findCell,
  findPassages,
  findRow,
  findText,
  inlineMarkdown,
  type Located,
  type ParseInline,
  replacePassage,
  sameText,
  setCellProps,
  type TableShape,
  type TextPart,
  tableShape,
  textParts,
  withCompatibleMarks,
} from './passages.ts'

export { DocError } from './errors.ts'

/**
 * The only file, with its helper `passages.ts`, that touches Yjs, ProseMirror and BlockNote internals. Everything else
 * works with bytes (Yjs updates) and block objects. Most functions here are pure and synchronous, so that they can run
 * in a worker thread.
 *
 * Changes to a document are always computed as a difference: the document is turned into a ProseMirror document, the
 * operations are applied to that, and `updateYFragment` writes only what differs back into Yjs. The result is a small
 * Yjs update that merges with whatever people type at the same time.
 */

let shared: BlockNoteEditor | null = null
/** A headless editor that only provides the schema. Same options as the browser, see `EDITOR_SCHEMA_OPTIONS`. */
export function editor(): BlockNoteEditor {
  shared ??= BlockNoteEditor.create({
    schema: createTwigpageSchema(),
    ...EDITOR_SCHEMA_OPTIONS,
    // The browser adds the same mark through BlockNote's comments extension.
    extensions: [createExtension({ key: 'comments', tiptapExtensions: [CommentMark] })],
  }) as unknown as BlockNoteEditor
  return shared
}
export const pmSchema = (): Schema => editor().pmSchema

// Live documents ------------------------------------------------------------------------------------------------------

export type YDoc = Y.Doc
export const encodeState = (doc: Y.Doc): Uint8Array => Y.encodeStateAsUpdate(doc)
/** Applies an update in one transaction with the given origin. */
export const applyUpdate = (doc: Y.Doc, update: Uint8Array, origin: unknown): void => Y.applyUpdate(doc, update, origin)
export const mergeUpdates = (updates: Uint8Array[]): Uint8Array => Y.mergeUpdates(updates)

/** Throws if the bytes are not a Yjs update. Cheap compared to loading. */
export function checkUpdate(bytes: Uint8Array): void {
  try {
    Y.decodeUpdate(bytes)
  } catch (error) {
    throw new DocError('internal', `The stored document cannot be read: ${(error as Error).message}`)
  }
}

/** True if `update` contains nothing that `doc` does not have yet. */
export function containsUpdate(doc: Y.Doc, update: Uint8Array): boolean {
  return Y.snapshotContainsUpdate(Y.snapshot(doc), update)
}

function load(state: Uint8Array): Y.Doc {
  const doc = new Y.Doc({ gc: true })
  if (state.length > 0) Y.applyUpdate(doc, state)
  return doc
}

/** Marks a document whose structure the schema does not allow, so that callers can repair it instead of failing. */
export const INVALID_CONTENT = 'invalid_content'
const invalidContent = () =>
  new DocError('internal', 'The document contains content this server version does not know.', {
    reason: INVALID_CONTENT,
  })

/** True for the error of `toPm` about content the schema does not allow, also after it crossed the worker boundary. */
export const isInvalidContent = (error: unknown): boolean =>
  (error as { details?: { reason?: unknown } } | null)?.details?.reason === INVALID_CONTENT

/**
 * Turns the fragment into a ProseMirror document. `y-prosemirror` silently deletes Yjs content that does not fit the
 * schema while doing so, and leaves structures the schema forbids; `valid` is false then.
 */
function convert(doc: Y.Doc): { node: PmNode; valid: boolean } {
  let changed = false
  const watch = () => {
    changed = true
  }
  doc.on('update', watch)
  try {
    const node = yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment(DOC_FRAGMENT), pmSchema())
    if (changed) return { node, valid: false }
    try {
      node.check()
    } catch {
      return { node, valid: false }
    }
    return { node, valid: true }
  } finally {
    doc.off('update', watch)
  }
}

/**
 * The ProseMirror document of a valid fragment. Content that does not fit the schema is refused, because a change
 * computed from the converted document would delete that content for everybody.
 */
function toPm(doc: Y.Doc): PmNode {
  const { node, valid } = convert(doc)
  if (!valid) throw invalidContent()
  return node
}

/**
 * The closest valid document: children that do not fit their parent are left out, missing required content is filled
 * in, marks a node does not allow are removed. Used only after the original was kept in a version.
 */
function repairNode(node: PmNode): PmNode | null {
  if (node.isText) return node
  let match = node.type.contentMatch
  const kept: PmNode[] = []
  node.forEach((child) => {
    let fixed = repairNode(child)
    if (!fixed) return
    if (fixed.marks.length > 0) fixed = fixed.mark(fixed.marks.filter((mark) => node.type.allowsMarkType(mark.type)))
    const next = match.matchType(fixed.type)
    if (!next) return
    kept.push(fixed)
    match = next
  })
  const end = match.fillBefore(Fragment.empty, true)
  try {
    if (!end) throw new Error('no valid end')
    const result = node.type.create(node.attrs, Fragment.from(kept).append(end), node.marks)
    result.check()
    return result
  } catch {
    return node.type.createAndFill(node.attrs, null, node.marks)
  }
}

function repairedPm(node: PmNode): PmNode {
  const repaired = repairNode(node)
  if (repaired) return repaired
  const schema = pmSchema()
  return schema.node('doc', null, [schema.node('blockGroup', null, toNodes([emptyParagraph()]))])
}

/**
 * The Yjs update that turns a document the schema does not allow into the closest valid one, or null if it is valid.
 * It deletes what cannot be shown, so the caller keeps the state before in a version first.
 */
export function repairUpdate(state: Uint8Array): Uint8Array | null {
  const doc = load(state)
  return captureUpdate(doc, () => {
    const { node, valid } = convert(doc)
    if (valid) return
    writeInto(doc, repairedPm(node))
  })
}

/** Runs `change` and returns the Yjs update it caused, or null if nothing changed. */
function captureUpdate(doc: Y.Doc, change: () => void): Uint8Array | null {
  const updates: Uint8Array[] = []
  const collect = (update: Uint8Array) => void updates.push(update)
  doc.on('update', collect)
  try {
    change()
  } finally {
    doc.off('update', collect)
  }
  return updates.length === 0 ? null : Y.mergeUpdates(updates)
}

/** `moved`: blocks the change moved, so that they, and not the blocks around them, get new elements. */
function writeDiff(doc: Y.Doc, target: PmNode, moved?: ReadonlySet<string>): Uint8Array | null {
  return captureUpdate(doc, () => writeInto(doc, target, moved))
}

/** Writes `target` into the document, block by block (see `writeBlock`). */
function writeInto(doc: Y.Doc, target: PmNode, moved?: ReadonlySet<string>): void {
  const meta: WriteMeta = { mapping: new Map(), isOMark: new Map() }
  const root = doc.getXmlFragment(DOC_FRAGMENT)
  const yGroup = root.length === 1 ? root.get(0) : null
  const pGroup = target.childCount === 1 ? target.child(0) : null
  if (yGroup instanceof Y.XmlElement && yGroup.nodeName === 'blockGroup' && pGroup?.type.name === 'blockGroup')
    writeBlock(doc, yGroup, pGroup, meta, moved)
  updateYFragment(doc, root, target, meta as never)
}

// Stamps --------------------------------------------------------------------------------------------------------------

/**
 * Every stored state carries a stamp: an item in a root map that only the server writes, created for that save and
 * stored with it. A browser keeps the stamps it has seen. If it later sends a stamp that the stored document does not
 * contain, the database has lost saves it once had (restored from an older backup), and merging the browser's state
 * would silently bring the newer content back into the restored page.
 */
export const STAMPS = 'twigpage'

/** Writes stamps as one Yjs client. Thrown away after a save that did not commit, so its clock never has gaps. */
export class Stamper {
  readonly #doc = new Y.Doc()
  next(revision: number): Uint8Array {
    return captureUpdate(this.#doc, () => this.#doc.getMap(STAMPS).set('saved', `${STAMP_PREFIX}${revision}`))!
  }
}
/**
 * Stamps are recognised by their value: an encoded item names its parent map only when it has no neighbour, and
 * every stamp after the first has one (the stamp it replaces).
 */
const STAMP_PREFIX = 'twigpage-stamp:'

export interface ItemId {
  client: number
  clock: number
}

/** Stamps in `update` (a Yjs update) that `state` (a state vector of the document) does not contain. */
export function unknownStamps(state: Map<number, number>, update: Uint8Array): ItemId[] {
  const found: ItemId[] = []
  for (const struct of Y.decodeUpdate(update).structs) {
    if (!(struct instanceof Y.Item)) continue
    const value = (struct.content as { arr?: unknown[] }).arr?.[0]
    if (typeof value !== 'string' || !value.startsWith(STAMP_PREFIX)) continue
    if ((state.get(struct.id.client) ?? 0) <= struct.id.clock) found.push(struct.id)
  }
  return found
}

export const stateVectorOf = (doc: Y.Doc): Map<number, number> => Y.decodeStateVector(Y.encodeStateVector(doc))

/** Whether a stored state contains all the given items. */
export function containsItems(state: Uint8Array, ids: readonly ItemId[]): boolean {
  const vector = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(state))
  return ids.every((id) => (vector.get(id.client) ?? 0) > id.clock)
}

// Blocks --------------------------------------------------------------------------------------------------------------

/**
 * Blocks of a stored state. Refuses a document the schema does not allow; with `repaired`, reads it as its repaired
 * form instead, so that a broken writer cannot make a page unreadable.
 */
export function stateToBlocks(state: Uint8Array, repaired = false): TwigpageBlock[] {
  if (!repaired) return docToBlocks(toPm(load(state))) as TwigpageBlock[]
  const { node, valid } = convert(load(state))
  return docToBlocks(valid ? node : repairedPm(node)) as TwigpageBlock[]
}

/** Checks that a stored document can be opened. Throws a DocError otherwise. */
export function validateState(state: Uint8Array): void {
  checkUpdate(state)
  toPm(load(state))
}

const emptyParagraph = (): TwigpagePartialBlock => ({ id: randomUUID(), type: 'paragraph' })

/** A new document. Always has at least one block, so that two browsers opening it never both add the first one. */
export function blocksToState(blocks: readonly TwigpagePartialBlock[]): Uint8Array {
  const list = acceptBlocks(blocks.length > 0 ? blocks : [emptyParagraph()])
  const doc = new Y.Doc()
  writeDiff(doc, newRoot(list))
  return Y.encodeStateAsUpdate(doc)
}

/** A document with nothing but these blocks. */
function newRoot(blocks: readonly TwigpagePartialBlock[]): PmNode {
  const schema = pmSchema()
  const nodes = toNodes(withIds(blocks, new Set()))
  for (const node of nodes)
    if (!node.type.isInGroup('blockGroupChild')) throw bad(`A ${typeOf(node)} can only be inside a column list.`)
  const root = schema.node('doc', null, [schema.node('blockGroup', null, nodes)])
  checkBlockCount(root)
  return root
}

/** A copy of the blocks where every block, children included, has an id that is not in `taken`. */
export function withIds(blocks: readonly TwigpagePartialBlock[], taken: Set<string>): TwigpagePartialBlock[] {
  return blocks.map((block) => {
    let id = block.id
    if (id === undefined || taken.has(id)) id = randomUUID()
    taken.add(id)
    return { ...block, id, children: withIds((block.children ?? []) as TwigpagePartialBlock[], taken) }
  }) as TwigpagePartialBlock[]
}

function toNodes(blocks: readonly TwigpagePartialBlock[]): PmNode[] {
  const schema = pmSchema()
  return blocks.map((block) => {
    try {
      const node = blockToNode(block as never, schema)
      const result = node.copy(withCompatibleMarks(node.content))
      result.check()
      return result
    } catch (error) {
      throw bad(`Block ${block.id ?? ''} cannot be stored: ${(error as Error).message}`)
    }
  })
}

export const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

/**
 * Short fingerprint of a block with its children. Comment marks are not part of block objects, so a new comment does
 * not make an agent's edit outdated.
 */
export const checksum = (block: TwigpageBlock): string =>
  createHash('sha256').update(canonical(block)).digest('hex').slice(0, 10)

export function countBlocks(blocks: readonly { children: readonly unknown[] }[]): number {
  let count = 0
  for (const block of blocks) count += 1 + countBlocks(block.children as { children: unknown[] }[])
  return count
}

export function findBlock(blocks: readonly TwigpageBlock[], id: string): TwigpageBlock | null {
  for (const block of blocks) {
    if (block.id === id) return block
    const inner = findBlock(block.children, id)
    if (inner) return inner
  }
  return null
}

// Validation of incoming blocks ---------------------------------------------------------------------------------------

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

interface PropSpecLike {
  default?: unknown
  type?: string
  values?: readonly unknown[]
}

/** Names that Markdown has for properties. A block type that has a property of that name itself keeps it. */
const MARKDOWN_NAMES: Record<string, string> = {
  align: 'textAlignment',
  text: 'textColor',
  background: 'backgroundColor',
  src: 'url',
  width: 'previewWidth',
  id: 'databaseId',
  view: 'viewId',
}

/** Properties by their own names; the names Markdown uses (`background`) are accepted as well. */
function ownNames<T>(specs: Record<string, PropSpecLike>, props: Record<string, T>): Record<string, T> {
  const own = (key: string) => {
    const name = Object.hasOwn(MARKDOWN_NAMES, key) ? MARKDOWN_NAMES[key]! : key
    return Object.hasOwn(specs, key) || !Object.hasOwn(specs, name) ? key : name
  }
  return Object.fromEntries(Object.entries(props).map(([key, value]) => [own(key), value]))
}

const COLOUR_PROPS = new Set(['backgroundColor', 'textColor'])

/** A property's own name, and the name Markdown has for it if that works too. */
function nameWithAlias(name: string, specs: Record<string, PropSpecLike>): string {
  const alias = Object.keys(MARKDOWN_NAMES).find((key) => MARKDOWN_NAMES[key] === name && !Object.hasOwn(specs, key))
  return alias ? `${alias} or ${name}` : name
}

/**
 * `single`: values that a caller sets one by one (`set_props`), by either name. Colours must be known there; content
 * from Markdown or another product keeps any colour, so that nothing of it is refused.
 */
function checkProps(where: string, specs: Record<string, PropSpecLike>, props: unknown, single = false): void {
  if (props === undefined) return
  if (!isObject(props)) throw bad(`${where}: props must be an object.`)
  for (const [key, value] of Object.entries(props)) {
    const spec = Object.hasOwn(specs, key) ? specs[key] : undefined
    if (!spec) {
      const names = Object.keys(specs).map((name) => (single ? nameWithAlias(name, specs) : name))
      throw bad(
        `${where}: unknown property "${key}". ${names.length > 0 ? `Valid names: ${names.join(', ')}.` : 'It has no properties.'}`,
      )
    }
    const name = single ? nameWithAlias(key, specs) : key
    const type = spec.type ?? typeof spec.default
    if (typeof value !== type) throw bad(`${where}: property "${name}" must be a ${type}.`)
    const values = spec.values ?? (single && COLOUR_PROPS.has(key) ? COLORS : undefined)
    if (values && !values.includes(value))
      throw bad(`${where}: property "${name}" has an invalid value. Valid values: ${values.join(', ')}.`)
  }
}

/** Specifications of a block type's properties. */
export const propSpecs = (type: string): Record<string, PropSpecLike> =>
  (editor().schema.blockSchema as Record<string, { propSchema: Record<string, PropSpecLike> }>)[type]?.propSchema ?? {}

function checkStyles(where: string, styles: unknown): void {
  if (styles === undefined) return
  if (!isObject(styles)) throw bad(`${where}: styles must be an object.`)
  const schema = editor().schema.styleSchema as Record<string, { propSchema: 'boolean' | 'string' }>
  for (const [key, value] of Object.entries(styles)) {
    const spec = schema[key]
    if (!spec) throw bad(`${where}: unknown style "${key}".`)
    if (typeof value !== spec.propSchema) throw bad(`${where}: style "${key}" must be a ${spec.propSchema}.`)
  }
}

function checkInline(where: string, content: unknown): void {
  if (content === undefined || typeof content === 'string') return
  if (!Array.isArray(content)) throw bad(`${where}: content must be text or a list.`)
  const schema = editor().schema.inlineContentSchema as Record<string, unknown>
  for (const item of content) {
    if (typeof item === 'string') continue
    if (!isObject(item) || typeof item['type'] !== 'string') throw bad(`${where}: invalid inline content.`)
    const type = item['type']
    if (type === 'text') {
      if (typeof item['text'] !== 'string') throw bad(`${where}: text without text.`)
      checkStyles(where, item['styles'])
    } else if (type === 'link') {
      if (typeof item['href'] !== 'string') throw bad(`${where}: link without href.`)
      checkInline(where, item['content'])
    } else {
      const spec = schema[type]
      if (!isObject(spec)) throw bad(`${where}: unknown inline content "${type}".`)
      checkProps(where, spec['propSchema'] as Record<string, PropSpecLike>, item['props'])
    }
  }
}

const BLOCK_KEYS = new Set(['id', 'type', 'props', 'content', 'children'])

/** Refuses unknown block types, properties, styles and inline content. */
/** Checks blocks from outside (API, MCP, importer) and returns them without addresses a browser could run. */
export function acceptBlocks<T = TwigpagePartialBlock>(blocks: readonly unknown[]): T[] {
  validateBlocks(blocks)
  return withoutUnsafeUrls(blocks) as T[]
}

/**
 * A copy without unsafe addresses, the way Markdown is read: a link keeps its text and loses the address; an image,
 * media file or bookmark keeps its other properties and gets an empty address.
 */
export function withoutUnsafeUrls<T>(blocks: readonly T[]): T[] {
  const unsafe = findUnsafeUrls(blocks)
  if (unsafe.length === 0) return [...blocks]
  const copy = structuredClone(blocks) as unknown[]
  const at = (path: string[]) =>
    path.reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], copy)
  // Last first: replacing a link by its text shifts the items after it in the same list.
  for (const { path } of unsafe.reverse()) {
    const keys = path.split('.')
    if (keys.at(-1) === 'url') {
      const props = at(keys.slice(0, -1)) as Record<string, unknown>
      props['url'] = ''
      continue
    }
    const index = Number(keys.at(-2))
    const list = at(keys.slice(0, -2)) as unknown[]
    const link = list[index] as { content?: unknown }
    const text = Array.isArray(link.content) ? link.content : typeof link.content === 'string' ? [link.content] : []
    list.splice(index, 1, ...text)
  }
  return copy as T[]
}

/**
 * Blocks as readers get them. A document written live (Yjs) is not checked like API input, so what a modified
 * client stored is made safe here: no unsafe addresses, and blocks nested deeper than the API allows are moved up to
 * the deepest allowed level, after their parent, so that nothing is lost and the response stays valid.
 */
export function readableBlocks(blocks: readonly TwigpageBlock[]): TwigpageBlock[] {
  const safe = withoutUnsafeUrls(blocks)
  if (nestingDepth(safe, 'children', MAX_BLOCK_DEPTH) <= MAX_BLOCK_DEPTH) return safe
  // Without recursion: hostile nesting must not overflow the stack.
  const flatten = (block: TwigpageBlock): TwigpageBlock[] => {
    const out: TwigpageBlock[] = []
    const stack: TwigpageBlock[] = [block]
    while (stack.length > 0) {
      const next = stack.pop()!
      out.push({ ...next, children: [] })
      for (let i = next.children.length - 1; i >= 0; i--) stack.push(next.children[i] as TwigpageBlock)
    }
    return out
  }
  const cut = (list: TwigpageBlock[], depth: number): TwigpageBlock[] => {
    if (depth < MAX_BLOCK_DEPTH)
      return list.map((block) => ({ ...block, children: cut(block.children as TwigpageBlock[], depth + 1) }))
    return list.flatMap(flatten)
  }
  // Depth is at most the nesting of a document, which ProseMirror built recursively already, so this recursion is
  // bounded by MAX_BLOCK_DEPTH levels and then continues without recursion.
  return cut(safe, 1)
}

function checkBlockCount(doc: PmNode): void {
  let count = 0
  doc.descendants((node) => {
    if (node.type.name === 'blockContainer') count += 1
    return count <= MAX_PAGE_BLOCKS
  })
  if (count > MAX_PAGE_BLOCKS)
    throw new DocError(
      'too_large',
      `A page can have at most ${MAX_PAGE_BLOCKS.toLocaleString('en')} blocks. Split the content into several pages.`,
    )
}

export function validateBlocks(blocks: readonly unknown[], path = 'blocks'): void {
  // Checked once at the top, before the recursion below: deeper trees could not be read back through the API.
  if (path === 'blocks' && nestingDepth(blocks, 'children', MAX_BLOCK_DEPTH) > MAX_BLOCK_DEPTH)
    throw bad(`Blocks can be nested at most ${MAX_BLOCK_DEPTH} levels deep.`)
  const schema = editor().schema.blockSchema as Record<
    string,
    { propSchema: Record<string, PropSpecLike>; content: string }
  >
  blocks.forEach((block, index) => {
    const where = `${path}[${index}]`
    if (!isObject(block)) throw bad(`${where}: a block must be an object.`)
    for (const key of Object.keys(block)) if (!BLOCK_KEYS.has(key)) throw bad(`${where}: unknown field "${key}".`)
    const type = block['type'] ?? 'paragraph'
    if (typeof type !== 'string' || !schema[type]) throw bad(`${where}: unknown block type "${String(type)}".`)
    const spec = schema[type]
    if (block['id'] !== undefined && (typeof block['id'] !== 'string' || block['id'] === ''))
      throw bad(`${where}: invalid id.`)
    checkProps(where, spec.propSchema, block['props'])
    const content = block['content']
    if (spec.content === 'none' && content !== undefined) throw bad(`${where}: "${type}" has no content.`)
    if (spec.content === 'table') {
      if (content !== undefined && (!isObject(content) || content['type'] !== 'tableContent'))
        throw bad(`${where}: a table needs table content.`)
    } else if (spec.content !== 'none') checkInline(where, content)
    const children = block['children']
    if (children !== undefined) {
      if (!Array.isArray(children)) throw bad(`${where}: children must be a list.`)
      validateBlocks(children, `${where}.children`)
    }
  })
}

// Operations ----------------------------------------------------------------------------------------------------------

type Tr = Parameters<typeof insertBlocks>[0]
const asTr = (tr: Transform): Tr => tr as unknown as Tr

function locate(doc: PmNode, id: string): Located | null {
  let found: Located | null = null
  doc.descendants((node, pos) => {
    if (found) return false
    if (node.attrs['id'] === id && node.type.isInGroup('bnBlock')) {
      found = { node, pos }
      return false
    }
    return true
  })
  return found
}

function mustFind(doc: PmNode, id: string): Located {
  const found = locate(doc, id)
  if (!found) throw bad(`Block ${id} does not exist (any more).`)
  return found
}

function idsIn(doc: PmNode): Set<string> {
  const ids = new Set<string>()
  doc.descendants((node) => {
    if (node.type.isInGroup('bnBlock') && typeof node.attrs['id'] === 'string') ids.add(node.attrs['id'])
    return true
  })
  return ids
}

/**
 * Gives every block an id of its own. ProseMirror puts a block without one where something must not be empty, and
 * broken clients have stored the same id twice. Without ids that stay, nobody could name these blocks.
 */
function nameBlocks(tr: Transform): void {
  const seen = new Set<string>()
  tr.doc.descendants((node, pos) => {
    if (node.type.isInGroup('bnBlock')) {
      const id = node.attrs['id'] as string | null
      if (!id || seen.has(id)) tr.setNodeAttribute(pos, 'id', randomUUID())
      else seen.add(id)
    }
    return !node.isTextblock
  })
}

/** Checks a changed document and writes it. Whatever went wrong, a refusal is better than a broken page. */
function writeResult(doc: Y.Doc, tr: Transform, moved?: ReadonlySet<string>): Uint8Array | null {
  const seen = new Set<string>()
  tr.doc.descendants((node) => {
    if (!node.type.isInGroup('bnBlock')) return !node.isTextblock
    const id = idOf(node)
    if (id && seen.has(id)) throw bad(`The result would have two blocks with the id ${id}.`)
    seen.add(id)
    return true
  })
  nameBlocks(tr)
  checkBlockCount(tr.doc)
  try {
    tr.doc.check()
  } catch (error) {
    throw bad(`The result is not a valid document: ${(error as Error).message}`)
  }
  return tr.docChanged ? writeDiff(doc, tr.doc, moved) : null
}

/**
 * Puts blocks at a position. ProseMirror would split the blocks around it to make anything fit, so that a column list
 * became two.
 */
function insertAt(tr: Transform, pos: number, nodes: PmNode[]): void {
  const $pos = tr.doc.resolve(pos)
  const { parent } = $pos
  if (!parent.canReplace($pos.index(), $pos.index(), Fragment.from(nodes))) throw misplaced(parent, nodes)
  tr.insert(pos, nodes)
}

function misplaced(parent: PmNode, nodes: readonly PmNode[]): DocError {
  if (parent.type.name === 'columnList')
    return bad(
      `Directly inside the column list ${idOf(parent)} there can only be columns. To add to a column, give the column as \`parentId\` or a block inside it as \`after\`; to go below all columns, give \`after\` ${idOf(parent)}.`,
    )
  const wrong = nodes.find((node) => !node.type.isInGroup('blockGroupChild')) ?? nodes[0]!
  return bad(
    `A ${typeOf(wrong)} cannot be here. A column can only be in a column list, and a column list not in another column.`,
  )
}

/** Children of a block are inside its `blockGroup`; columns hold their blocks directly. */
function childArea(parent: Located): { start: number; end: number } | null {
  if (parent.node.type.name === 'blockContainer') {
    const group = parent.node.lastChild
    if (group?.type.name !== 'blockGroup') return null
    const groupPos = parent.pos + parent.node.nodeSize - 1 - group.nodeSize
    return { start: groupPos + 1, end: groupPos + group.nodeSize - 1 }
  }
  return { start: parent.pos + 1, end: parent.pos + parent.node.nodeSize - 1 }
}

/** Inserts nodes as children of a block, at the start or the end. */
function insertChildren(tr: Transform, parentId: string, nodes: PmNode[], atStart: boolean): void {
  const parent = mustFind(tr.doc, parentId)
  const area = childArea(parent)
  if (area) {
    insertAt(tr, atStart ? area.start : area.end, nodes)
    return
  }
  if (nodes.length === 0) return
  // No children yet: the group goes at the end of the block container.
  const group = pmSchema().nodes['blockGroup']!
  if (!group.validContent(Fragment.from(nodes))) throw misplaced(parent.node, nodes)
  insertAt(tr, parent.pos + parent.node.nodeSize - 1, [group.create(null, nodes)])
}

function rootArea(doc: PmNode): { start: number; end: number } {
  const group = doc.firstChild!
  return { start: 1, end: group.nodeSize - 1 }
}

/** Text blocks only: the editor has no comments on passages in tables. */
function ownText(block: Located): TextPart[] {
  const parts = block.node.firstChild?.isTextblock ? textParts(block) : []
  if (parts.length === 0) throw bad(`Block ${block.node.attrs['id']} has no text.`)
  return parts
}

export interface OperationInput {
  operations: readonly BlockOperation[]
  /** Converts Markdown of an operation to blocks. */
  markdownToBlocks: (markdown: string) => TwigpagePartialBlock[]
  /** Somebody has the page open for editing, perhaps with the cursor in an empty line at its end. */
  open?: boolean
}

export interface StaleBlock {
  blockId: string
  current: TwigpageBlock | null
}

/** Details of a `stale_block` error, before the blocks are written for the caller (see `tasks.ts`). */
export interface Refusal {
  /** `checksum`: the blocks changed after they were read, or are gone. `text`: a block does not hold the text named. */
  reason: 'checksum' | 'text'
  stale: StaleBlock[]
  /** The text that was not found, for a hint. */
  find?: string
  /** The content of the table cell in question as a paragraph, so that the refusal can say what the cell holds now. */
  cell?: TwigpageBlock
}

export interface OperationResult {
  /** Null if nothing changed. */
  update: Uint8Array | null
  before: TwigpageBlock[]
  after: TwigpageBlock[]
  /** Ids the operations named as changed, also if the block is the same as before. */
  touched: Set<string>
  /** Ids of blocks whose content the caller sent completely: new ones and the results of `replace`. */
  sent: Set<string>
  /** Ids that were the target of a `replace`. */
  replaced: Set<string>
  /** The ids of each move: one block, or a heading followed by the rest of its section. */
  moved: string[][]
  /** Operations, by index, after which the page was the same as before them. */
  unchanged: number[]
}

function bodyBlocks(
  op: { markdown?: string | undefined; blocks?: unknown[] | undefined },
  convert: (markdown: string) => TwigpagePartialBlock[],
): TwigpagePartialBlock[] {
  if ((op.markdown === undefined) === (op.blocks === undefined))
    throw bad('Give either `markdown` or `blocks` for each operation.')
  if (op.blocks !== undefined) return acceptBlocks(op.blocks)
  const blocks = convert(op.markdown!)
  validateBlocks(blocks)
  return blocks
}

/** Checks the ids of new blocks: none may exist in the page yet, and none may appear twice. */
function prepareNew(blocks: TwigpagePartialBlock[], existing: Set<string>, keepFirst?: string): TwigpagePartialBlock[] {
  const seen = new Set<string>()
  const visit = (list: readonly TwigpagePartialBlock[]) => {
    for (const block of list) {
      if (block.id !== undefined) {
        const isFirst = block === blocks[0]
        if (
          isFirst ? block.id !== keepFirst && existing.has(block.id) : block.id === keepFirst || existing.has(block.id)
        )
          throw bad(`Block id ${block.id} is already used in this page.`)
        if (seen.has(block.id)) throw bad(`Block id ${block.id} appears twice.`)
        seen.add(block.id)
      }
      visit((block.children ?? []) as TwigpagePartialBlock[])
    }
  }
  visit(blocks)
  // Fill in missing ids ourselves, so that the result can name the new blocks.
  const fill = (list: readonly TwigpagePartialBlock[]): TwigpagePartialBlock[] =>
    list.map((block) => ({
      ...block,
      id: block.id ?? randomUUID(),
      children: fill((block.children ?? []) as TwigpagePartialBlock[]),
    })) as TwigpagePartialBlock[]
  const result = fill(blocks)
  if (keepFirst && result[0]) result[0] = { ...result[0], id: keepFirst }
  for (const block of result) collectIds(block, existing)
  return result
}

function collectIds(block: TwigpagePartialBlock, into: Set<string>): void {
  if (block.id) into.add(block.id)
  for (const child of (block.children ?? []) as TwigpagePartialBlock[]) collectIds(child, into)
}

const idOf = (node: PmNode): string => node.attrs['id'] as string
const subtreeIds = (node: PmNode): string[] => [idOf(node), ...idsIn(node)]

/** The blocks directly inside a block. */
function childBlocks(node: PmNode): PmNode[] {
  const holder = node.type.name === 'blockContainer' ? node.lastChild : node
  const children: PmNode[] = []
  if (holder && holder.type.name !== 'blockContainer' && !holder.isTextblock)
    holder.forEach((child) => void (child.type.isInGroup('bnBlock') && children.push(child)))
  return children
}

function withChildren(node: PmNode, children: PmNode[]): PmNode {
  if (node.type.name !== 'blockContainer') return node.type.create(node.attrs, children)
  const group = children.length > 0 ? [pmSchema().nodes['blockGroup']!.create(null, children)] : []
  return node.type.create(node.attrs, [node.firstChild!, ...group])
}

/** The block that directly holds a block; null for one at the top of the page. */
function parentOf(doc: PmNode, { pos }: Located): PmNode | null {
  const $pos = doc.resolve(pos)
  for (let depth = $pos.depth; depth > 0; depth--)
    if ($pos.node(depth).type.isInGroup('bnBlock')) return $pos.node(depth)
  return null
}

const typeOf = (node: PmNode): string =>
  node.type.name === 'blockContainer' ? node.firstChild!.type.name : node.type.name

/** The operations of one request, applied one after the other to a copy of the document. */
class Edit {
  readonly tr: Transform
  readonly touched = new Set<string>()
  readonly sent = new Set<string>()
  readonly replaced = new Set<string>()
  readonly moved: string[][] = []
  /** The page before the first operation. */
  readonly #page: PmNode
  readonly #before: readonly TwigpageBlock[]
  readonly #existing: Set<string>
  readonly #input: OperationInput
  /** Top-level blocks of inserts so far. */
  readonly #inserted = new Set<string>()

  constructor(tr: Transform, before: readonly TwigpageBlock[], input: OperationInput) {
    this.tr = tr
    this.#page = tr.doc
    this.#before = before
    this.#existing = idsIn(tr.doc)
    this.#input = input
  }

  apply(op: BlockOperation): void {
    switch (op.op) {
      case 'append':
        if (op.parentId !== undefined && op.section !== undefined) throw bad('Give `parentId` or `section`, not both.')
        if (op.section !== undefined) this.#appendToSection(op.section, this.#body(op))
        else if (op.parentId === undefined) this.#append(this.#body(op))
        else insertChildren(this.tr, idOf(this.#find(op.parentId).node), this.#add(this.#body(op)), false)
        break
      case 'insert':
        this.#insert(op.after, this.#body(op))
        break
      case 'replace':
        this.#replace(op.blockId, this.#body(op), op.removeNested === true)
        break
      case 'delete':
        this.#delete(op.blockId)
        break
      case 'set_props':
        this.#setProps(op.blockId, op.props)
        break
      case 'replace_text':
        this.#replaceText(op.blockId, op.find, op.replace)
        break
      case 'set_cell':
        this.#setCell(op)
        break
      case 'add_row':
        this.#addRow(op)
        break
      case 'delete_row':
        this.#deleteRow(op)
        break
      case 'move':
        this.#move(op.blockId, op.after, op.parentId, op.section === true)
        break
    }
  }

  /** Reads text for a block the way the block shows it: cells of a table have rules of their own. */
  #parser(block: Located): ParseInline {
    const read = typeOf(block.node) === 'table' ? cellMarkdown : inlineMarkdown
    return (markdown) => read(markdown, pmSchema(), this.#input.markdownToBlocks)
  }

  #find(id: string): Located {
    const found = locate(this.tr.doc, id)
    if (!found && findBlock(this.#before, id))
      throw bad(`Block ${id} does not exist any more: an earlier operation of the same call removed it.`)
    return found ?? mustFind(this.tr.doc, id)
  }

  #body(op: { markdown?: string | undefined; blocks?: unknown[] | undefined }): TwigpagePartialBlock[] {
    return bodyBlocks(op, this.#input.markdownToBlocks)
  }

  /** New blocks as nodes. `keepFirst`: the id the first one takes over from a block that goes away. */
  #add(body: TwigpagePartialBlock[], keepFirst?: string): PmNode[] {
    const blocks = prepareNew(body, this.#existing, keepFirst)
    for (const block of blocks) {
      collectIds(block, this.touched)
      collectIds(block, this.sent)
    }
    return toNodes(blocks)
  }

  /**
   * At the end of the page. A page without content has one empty paragraph, which the new blocks replace. While
   * somebody has the page open, an empty last line stays below the new blocks instead: their cursor may be in it, and
   * what they type at this moment must not go away with it.
   */
  #append(body: TwigpagePartialBlock[]): void {
    const { end } = rootArea(this.tr.doc)
    const group = this.tr.doc.firstChild!
    const last = group.lastChild!
    const isEmpty = last.childCount === 1 && typeOf(last) === 'paragraph' && last.firstChild!.content.size === 0
    const lastStart = end - last.nodeSize
    if (isEmpty && this.#input.open) insertAt(this.tr, lastStart, this.#add(body))
    else if (isEmpty && group.childCount === 1 && body.length > 0) {
      const nodes = this.#add(body, body[0]!.id === undefined ? idOf(last) : undefined)
      if (!group.type.validContent(Fragment.from(nodes))) throw misplaced(group, nodes)
      this.tr.replaceWith(lastStart, end, nodes)
    } else insertAt(this.tr, end, this.#add(body))
  }

  /**
   * Blocks that earlier inserts of the call put at the same place stay in front: several inserts after one block appear
   * in the order they were given.
   */
  #insert(after: string | null, body: TwigpagePartialBlock[]): void {
    const target = after === null ? null : this.#find(after)
    let pos = target ? target.pos + target.node.nodeSize : rootArea(this.tr.doc).start
    for (let next = this.tr.doc.resolve(pos).nodeAfter; next && this.#inserted.has(idOf(next)); ) {
      pos += next.nodeSize
      next = this.tr.doc.resolve(pos).nodeAfter
    }
    const nodes = this.#add(body)
    insertAt(this.tr, pos, nodes)
    for (const node of nodes) this.#inserted.add(idOf(node))
  }

  /** After the last block of the heading's section, which ends before the next heading of the same or a higher level. */
  #appendToSection(given: string, body: TwigpagePartialBlock[]): void {
    const known = locate(this.tr.doc, given) !== null || findBlock(this.#before, given) !== null
    // Only when there is no such block: then the caller has most likely given the text of the heading.
    const headingId = known ? given : headingByText(docToBlocks(this.tr.doc) as TwigpageBlock[], given)
    const heading = this.#find(headingId)
    const section = sectionOf(this.tr.doc, heading)
    insertAt(this.tr, heading.pos + section.reduce((size, node) => size + node.nodeSize, 0), this.#add(body))
  }

  /**
   * Nested blocks stay below the first new block, untouched, unless the new content has nested blocks itself: then it
   * is everything that is below the block from now on. Either way, nested blocks that appear in the new content
   * unchanged are the same blocks as before, with their ids, comments and whatever people type in them meanwhile.
   */
  #replace(blockId: string, body: TwigpagePartialBlock[], removeNested: boolean): void {
    const { node: target, pos } = this.#find(blockId)
    if (body.length === 0) throw bad('The new content is empty. Use `delete` to remove a block.')
    const nested = new Map<string, PmNode>()
    target.descendants((node) => {
      if (node.type.isInGroup('bnBlock')) nested.set(idOf(node), node)
      return !node.isTextblock
    })
    const complete = removeNested || body.some((block) => block.children?.length)
    if (!complete && nested.size > 0 && target.type.name !== 'blockContainer')
      throw bad(
        `Block ${blockId} is a ${typeOf(target)} with ${nested.size} blocks inside, which the new content does not have. Send the blocks that should stay too, or set \`removeNested\` to remove them.`,
      )
    for (const id of subtreeIds(target)) this.#existing.delete(id)
    const fresh = this.#add(body, blockId)
    const same = unchangedNested(fresh, nested, this.tr.doc)
    const taken = new Set([...same.values()].map(idOf))
    const staying = (old: PmNode): PmNode[] =>
      complete
        ? []
        : childBlocks(old)
            .filter((child) => !taken.has(idOf(child)))
            .map((child) => withChildren(child, staying(child)))
    const build = (node: PmNode, old: PmNode | undefined): PmNode => {
      const children = childBlocks(node).map((child) => build(child, same.get(idOf(child))))
      const unchanged = old && contentKey(old, this.tr.doc) === contentKey(node, this.tr.doc)
      return withChildren(unchanged ? old : node, [...children, ...(old ? staying(old) : [])])
    }
    const nodes = fresh.map((node, index) => build(node, index === 0 ? target : same.get(idOf(node))))
    const $pos = this.tr.doc.resolve(pos)
    if (!$pos.parent.canReplace($pos.index(), $pos.index() + 1, Fragment.from(nodes)))
      throw bad(`Block ${blockId} is a ${typeOf(target)}; a ${typeOf(nodes[0]!)} cannot take its place.`)
    this.tr.replaceWith(pos, pos + target.nodeSize, nodes)
    for (const id of idsIn(this.tr.doc)) this.#existing.add(id)
    this.replaced.add(blockId)
    // Blocks that stayed the same are not news to the caller.
    for (const id of same.keys()) for (const set of [this.touched, this.sent]) set.delete(id)
  }

  #delete(blockId: string): void {
    for (const id of subtreeIds(this.#find(blockId).node)) {
      this.#existing.delete(id)
      this.touched.delete(id)
    }
    removeAndInsertBlocks(asTr(this.tr), [blockId], [])
  }

  #setProps(blockId: string, given: Record<string, string | number | boolean>): void {
    const specs = propSpecs(typeOf(this.#find(blockId).node))
    const props = ownNames(specs, given)
    checkProps(`Block ${blockId}`, specs, props, true)
    updateBlock(this.tr, blockId, { props } as never)
    this.touched.add(blockId)
  }

  #replaceText(blockId: string, find: string, replace: string): void {
    const block = this.#find(blockId)
    if (textParts(block).length === 0)
      throw bad(`Block ${blockId} (${typeOf(block.node)}) has no text. \`set_props\` changes its properties.`)
    const parse = this.#parser(block)
    const { passages, markup, cellProps } = findText(block, find, parse)
    const [passage] = passages
    if (!passage)
      throw this.#withoutText(block, `the text to replace was not found in block ${blockId}`, this.#isOurs(block), {
        find,
      })
    if (passages.length > 1) {
      const cell = typeOf(block.node) === 'table' ? ', or change one cell with `set_cell`' : ''
      throw bad(`The text to replace occurs ${passages.length} times in block ${blockId}; make it unique${cell}.`)
    }
    // Properties named in the old text and not in the new one are gone, like everything else in it.
    const { cell } = passage.part
    if (cell)
      for (const name of Object.keys(cellProps))
        setCellProps(this.tr, cell, { [name]: cell.node.type.spec.attrs![name]!.default })
    if (!replacePassage(this.tr, passage, replace, markup, parse)) throw notInline('replace')
    this.touched.add(blockId)
  }

  #setCell(op: Extract<BlockOperation, { op: 'set_cell' }>): void {
    const block = this.#find(op.blockId)
    if (typeOf(block.node) !== 'table') throw bad(`Block ${op.blockId} is not a table.`)
    const parse = this.#parser(block)
    const cell = findCell(block, op.row, op.column, parse)
    const old = op.old?.trim() ?? ''
    if (old === '' ? !cell.empty : !sameText(cell.part.node, old, parse)) {
      const where = `the cell in row ${cell.row + 1}, column ${cell.column + 1} of block ${op.blockId}`
      const original = locate(this.#page, op.blockId)
      const before = original && cellAt(original, cell.row, cell.column)
      throw this.#withoutText(
        block,
        old === ''
          ? `${where} is not empty. To change it, give its present text as \`old\``
          : `${where} does not hold the text given as \`old\``,
        !before?.part.node.eq(cell.part.node),
        { cell: cellBlock(nodeToBlock(block.node, this.tr.doc) as TwigpageBlock, cell.row, cell.index) },
      )
    }
    const { start, node } = cell.part
    const parsed = parse(op.markdown)
    if (!parsed) throw notInline('markdown')
    if (parsed.content.size > 0) this.tr.replaceWith(start, start + node.content.size, parsed.content)
    else this.tr.delete(start, start + node.content.size)
    setCellProps(this.tr, cell.part.cell, parsed.cellProps)
    this.touched.add(op.blockId)
  }

  /** A table for an operation on its rows. Cells that span rows would have to change with them. */
  #rowsOf(blockId: string): { block: Located; parse: ParseInline; shape: TableShape } {
    const block = this.#find(blockId)
    if (typeOf(block.node) !== 'table') throw bad(`Block ${blockId} is not a table.`)
    const shape = tableShape(block)
    if (shape.tall) throw bad(`Table ${blockId} has cells that span several rows. Change it with \`replace\`.`)
    return { block, parse: this.#parser(block), shape }
  }

  #addRow(op: Extract<BlockOperation, { op: 'add_row' }>): void {
    const { block, parse, shape } = this.#rowsOf(op.blockId)
    if (op.cells.length > shape.columns)
      throw bad(`Table ${op.blockId} has ${shape.columns} columns, but ${op.cells.length} cells were given.`)
    const at = op.after === undefined ? shape.rows.length - 1 : findRow(block, op.after, parse)
    // The new cells are of the kind the last row has: a header column stays one.
    const model = shape.rows.length > 1 ? shape.rows.at(-1)!.cells : []
    const schema = pmSchema()
    const cells = Array.from({ length: shape.columns }, (_, column) => {
      const like = model.find((cell) => cell.column <= column && column < cell.column + cell.colspan)?.part.cell.node
      const type = like?.type ?? schema.nodes['tableCell']!
      const parsed = parse(op.cells[column] ?? '')
      if (!parsed) throw notInline(`cells[${column}]`)
      const paragraph = schema.nodes['tableParagraph']!.create(null, parsed.content)
      return type.create({ ...parsed.cellProps }, paragraph)
    })
    const row = shape.rows[at]!
    insertAt(this.tr, row.pos + row.node.nodeSize, [schema.nodes['tableRow']!.create(null, cells)])
    this.touched.add(op.blockId)
  }

  #deleteRow(op: Extract<BlockOperation, { op: 'delete_row' }>): void {
    const { block, parse, shape } = this.#rowsOf(op.blockId)
    const at = findRow(block, op.row, parse)
    if (shape.rows.length === 1) throw bad(`This is the only row of table ${op.blockId}: \`delete\` removes the table.`)
    const { cells, pos, node } = shape.rows[at]!
    const original = locate(this.#page, op.blockId)
    const isOurs = !original?.node.eq(block.node)
    if (op.old.length !== cells.length)
      throw this.#withoutText(
        block,
        `row ${at + 1} of table ${op.blockId} has ${cells.length} cells, but \`old\` has ${op.old.length} texts: give the present text of each cell`,
        isOurs,
      )
    const wrong = cells.findIndex((cell, index) => {
      const old = op.old[index]!.trim()
      return old === '' ? !cell.empty : !sameText(cell.part.node, old, parse)
    })
    if (wrong !== -1)
      throw this.#withoutText(
        block,
        `the cell in row ${at + 1}, column ${cells[wrong]!.column + 1} of table ${op.blockId} does not hold the text given as \`old[${wrong}]\``,
        isOurs,
        { cell: cellBlock(nodeToBlock(block.node, this.tr.doc) as TwigpageBlock, at, cells[wrong]!.index) },
      )
    this.tr.delete(pos, pos + node.nodeSize)
    this.touched.add(op.blockId)
  }

  /** Whether earlier operations of the call have changed the block's own content. */
  #isOurs(block: Located): boolean {
    const old = locate(this.#page, idOf(block.node))?.node.firstChild
    return !old || !block.node.firstChild!.eq(old)
  }

  /**
   * The caller expected another text in a block. Shows the block as it is now, without the operations so far. `isOurs`:
   * earlier operations of the call have changed the text in question.
   */
  #withoutText(
    block: Located,
    message: string,
    isOurs: boolean,
    { find, cell }: { find?: string; cell?: TwigpageBlock } = {},
  ): DocError {
    const id = idOf(block.node)
    const current = findBlock(this.#before, id) ?? (nodeToBlock(block.node, this.tr.doc) as TwigpageBlock)
    const reason = isOurs
      ? ': an earlier operation of the same call has written to this block, and each operation sees what those before it did'
      : ''
    const hint = find !== undefined && !isOurs ? { find } : {}
    const refusal: Refusal = { reason: 'text', stale: [{ blockId: id, current }], ...hint, ...(cell ? { cell } : {}) }
    return new DocError('stale_block', `${message}${reason}.`, refusal)
  }

  /** `parentId` null: at the top level of the page, which is also where `after: null` without it goes. */
  #move(blockId: string, after: string | null, given: string | null | undefined, section: boolean): void {
    const parentId = given ?? undefined
    const { doc } = this.tr
    const moving = this.#find(blockId)
    const nodes = section ? sectionOf(doc, moving) : [moving.node]
    const inside = new Set(nodes.flatMap(subtreeIds))
    if (after !== null && inside.has(after))
      throw bad(section ? 'A section cannot be moved into itself.' : 'A block cannot be moved after itself.')
    if (parentId !== undefined && inside.has(parentId)) throw bad('A block cannot be moved into itself.')
    const target = after === null ? null : this.#find(after)
    if (parentId !== undefined) this.#find(parentId)
    if (target) checkPlace(doc, moving.node, target, given)
    this.touched.add(blockId)
    const ids = nodes.map(idOf)
    this.moved.push(ids)
    // The whole page moves to its own start.
    if (after === null && parentId === undefined && nodes.length === doc.firstChild!.childCount) return
    // First in, then out: a column list goes away with the last block of a column, and it may be the target. In between,
    // the blocks at the new place have other ids.
    const names = new Map(ids.map((id) => [randomUUID() as string, id]))
    const copies = [...names.keys()].map((id, index) =>
      nodes[index]!.type.create({ ...nodes[index]!.attrs, id }, nodes[index]!.content),
    )
    if (target) insertAt(this.tr, target.pos + target.node.nodeSize, copies)
    else if (parentId !== undefined) insertChildren(this.tr, parentId, copies, true)
    else insertAt(this.tr, rootArea(doc).start, copies)
    removeAndInsertBlocks(asTr(this.tr), ids, [])
    this.tr.doc.descendants((node, pos) => {
      const id = names.get(idOf(node))
      if (id !== undefined) this.tr.setNodeAttribute(pos, 'id', id)
      return id === undefined && !node.isTextblock
    })
  }
}

/** One cell of a table as a paragraph with the same inline content. */
function cellBlock(table: TwigpageBlock, row: number, index: number): TwigpageBlock {
  const cell = (table.content as { rows?: { cells: unknown[] }[] } | undefined)?.rows?.[row]?.cells[index]
  const content = Array.isArray(cell) ? cell : ((cell as { content?: unknown[] } | undefined)?.content ?? [])
  const props = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' }
  return { id: 'cell', type: 'paragraph', props, content, children: [] } as unknown as TwigpageBlock
}

const notInline = (field: string) =>
  bad(`\`${field}\` must be text within one block. Use \`replace\` or \`insert\` for lists, headings or paragraphs.`)

/** What a block says itself, without its id and the blocks inside it. */
function contentKey(node: PmNode, doc: PmNode): string {
  const { type, props, content } = nodeToBlock(node, doc) as TwigpageBlock
  return canonical([type, props, content ?? null])
}

/** Pairs new blocks with the old nested blocks they repeat: by id, or else by the same content, in order. */
function unchangedNested(
  fresh: readonly PmNode[],
  nested: ReadonlyMap<string, PmNode>,
  doc: PmNode,
): Map<string, PmNode> {
  const pairs = new Map<string, PmNode>()
  if (nested.size === 0) return pairs
  const added = fresh.flatMap((node, index) => {
    const below: PmNode[] = index === 0 ? [] : [node]
    node.descendants((child) => {
      if (child.type.isInGroup('bnBlock')) below.push(child)
      return !child.isTextblock
    })
    return below
  })
  for (const node of added) if (nested.has(idOf(node))) pairs.set(idOf(node), nested.get(idOf(node))!)
  const byContent = new Map<string, PmNode[]>()
  for (const [id, node] of nested) {
    if (pairs.has(id)) continue
    const key = contentKey(node, doc)
    byContent.set(key, [...(byContent.get(key) ?? []), node])
  }
  for (const node of added) {
    if (pairs.has(idOf(node))) continue
    const old = byContent.get(contentKey(node, doc))?.shift()
    if (old) pairs.set(idOf(node), old)
  }
  return pairs
}

/**
 * The heading at `index` among its siblings and everything after it up to the next heading of the same or a higher
 * level. `level` is null for other blocks.
 */
function sectionFrom<T>(siblings: readonly T[], index: number, id: string, level: (item: T) => number | null): T[] {
  const own = level(siblings[index]!)
  if (own === null) throw bad(`Block ${id} is not a heading, so it has no section.`)
  const end = siblings.findIndex((item, i) => i > index && (level(item) ?? Number.POSITIVE_INFINITY) <= own)
  return siblings.slice(index, end === -1 ? undefined : end)
}

function sectionOf(doc: PmNode, heading: Located): PmNode[] {
  const $pos = doc.resolve(heading.pos)
  const level = (node: PmNode) => (typeOf(node) === 'heading' ? Number(node.firstChild!.attrs['level']) : null)
  return sectionFrom($pos.parent.children, $pos.index(), idOf(heading.node), level)
}

/**
 * The headings in reading order with the size of their sections, which end as in `sectionFrom`. `size`: of a block without
 * the blocks inside it. Every block is measured once, however many sections it is in.
 */
export function outlineOf(blocks: readonly TwigpageBlock[], size: (block: TwigpageBlock) => number): Outline {
  const headings: Outline['headings'] = []
  const measure = (siblings: readonly TwigpageBlock[]): number => {
    /** Sections that the next heading of their level or a higher one ends, with the size of what came before them. */
    const open: { heading: Outline['headings'][number]; before: number }[] = []
    let total = 0
    const close = (level: number) => {
      while (open.length > 0 && open.at(-1)!.heading.level >= level) {
        const { heading, before } = open.pop()!
        heading.chars = total - before
      }
    }
    for (const block of siblings) {
      if (block.type === 'heading') {
        const level = Number(block.props.level)
        close(level)
        const heading = { id: block.id, level, text: headingText(block), chars: 0 }
        headings.push(heading)
        open.push({ heading, before: total })
      }
      total += size(block) + measure(block.children)
    }
    close(0)
    return total
  }
  const chars = measure(blocks)
  return { chars, headings }
}

/** Headings named in a refusal at most: on a long page the rest is only counted. */
const MAX_NAMED_HEADINGS = 15

const headingText = (block: TwigpageBlock): string =>
  blocksToText([{ ...block, children: [] }])
    .replace(/\s+/g, ' ')
    .trim()
/** What a caller may have typed for a heading: with `## ` in front, other spaces or capitals. */
const asHeading = (text: string): string =>
  text
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()

function headingsOf(blocks: readonly TwigpageBlock[], into: TwigpageBlock[] = []): TwigpageBlock[] {
  for (const block of blocks) {
    if (block.type === 'heading') into.push(block)
    headingsOf(block.children, into)
  }
  return into
}

/**
 * The id of a heading that the caller named by its text, because there is no block with that id. Exactly one heading
 * must have the text; otherwise the refusal names the headings with their ids.
 */
export function headingByText(blocks: readonly TwigpageBlock[], given: string): string {
  const headings = headingsOf(blocks)
  const wanted = asHeading(given)
  const found = headings.filter((heading) => asHeading(headingText(heading)) === wanted)
  if (found.length === 1) return found[0]!.id
  const line = (heading: TwigpageBlock) =>
    `${'#'.repeat(Number((heading.props as { level?: number }).level) || 1)} ${headingText(heading) || '(empty)'} (${heading.id})`
  if (found.length > 1)
    throw bad(
      `${found.length} headings are "${excerpt(given, 80)}": give the id of one of them: ${found.slice(0, MAX_NAMED_HEADINGS).map(line).join('; ')}.`,
    )
  const named = headings.slice(0, MAX_NAMED_HEADINGS).map(line)
  const more =
    headings.length > named.length
      ? `, and ${headings.length - named.length} more (get_page with format "outline" shows them)`
      : ''
  throw bad(
    `There is no block with the id "${excerpt(given, 80)}" and no heading with this text. ${
      named.length ? `The headings of the page: ${named.join('; ')}${more}.` : 'The page has no headings.'
    }`,
  )
}

const excerpt = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

/** The same section for reading. `id` may also be the text of a heading, see `headingByText`. */
export function sectionBlocks(blocks: readonly TwigpageBlock[], given: string): TwigpageBlock[] {
  const id = findBlock(blocks, given) ? given : headingByText(blocks, given)
  const search = (siblings: readonly TwigpageBlock[]): TwigpageBlock[] | null => {
    const index = siblings.findIndex((block) => block.id === id)
    if (index !== -1)
      return sectionFrom(siblings, index, id, (block) => (block.type === 'heading' ? Number(block.props.level) : null))
    for (const block of siblings) {
      const found = search(block.children)
      if (found) return found
    }
    return null
  }
  return search(blocks)!
}

const LIST_ITEMS = new Set(['bulletListItem', 'numberedListItem', 'checkListItem'])

/** `after` decides into which block a moved block goes; that must be meant, not an accident. */
function checkPlace(doc: PmNode, moving: PmNode, after: Located, parentId: string | null | undefined): void {
  const parent = parentOf(doc, after)
  const afterId = idOf(after.node)
  if (parentId === null) {
    if (!parent) return
    throw bad(
      `Block ${afterId} is inside block ${idOf(parent)}, not at the top level of the page. To go to the top level, give a top-level block as \`after\`, or null to be first on the page.`,
    )
  }
  if (parentId !== undefined) {
    if (parent && idOf(parent) === parentId) return
    throw bad(
      `Block ${afterId} is ${parent ? `inside block ${idOf(parent)}` : 'at the top level of the page'}, not directly inside ${parentId}.`,
    )
  }
  if (typeOf(moving) !== 'heading' || !parent || !LIST_ITEMS.has(typeOf(parent))) return
  throw bad(
    `Block ${afterId} is inside the list item ${idOf(parent)}, so the heading would become part of that item. Use an \`after\` outside the list, or give \`parentId\` ${idOf(parent)} if this is meant.`,
  )
}

/**
 * Applies all operations to a copy of the document. Checksums are compared with the document as it was before the
 * request; any stale block refuses the whole request.
 */
export function applyOperations(state: Uint8Array, input: OperationInput): OperationResult {
  const doc = load(state)
  const tr = new Transform(toPm(doc))
  nameBlocks(tr)
  const before = docToBlocks(tr.doc) as TwigpageBlock[]
  refuseStale(before, input.operations)

  const edit = new Edit(tr, before, input)
  const unchanged: number[] = []
  for (const [index, op] of input.operations.entries()) {
    const where = `operations[${index}]`
    const previous = tr.doc
    try {
      edit.apply(op)
      if (tr.doc.eq(previous)) unchanged.push(index)
    } catch (error) {
      if (!(error instanceof DocError)) throw bad(`${where}: ${(error as Error).message}`, { operation: index })
      if (error.code !== 'bad_request' && error.code !== 'stale_block') throw error
      throw new DocError(error.code, `${where}: ${error.message}`, error.details ?? { operation: index })
    }
  }

  const { touched, sent, replaced, moved } = edit
  const update = writeResult(doc, tr, new Set(moved.flat()))
  return { update, before, after: docToBlocks(tr.doc) as TwigpageBlock[], touched, sent, replaced, moved, unchanged }
}

/** Operations that are refused at once if their block is gone. */
const CHECKED = new Set(['replace', 'delete', 'replace_text', 'set_cell', 'add_row', 'delete_row'])

/** Refuses operations on blocks that are not as the caller has read them, all at once. */
function refuseStale(blocks: readonly TwigpageBlock[], operations: readonly BlockOperation[]): void {
  const stale: StaleBlock[] = []
  for (const op of operations) {
    if (!CHECKED.has(op.op) || !('blockId' in op)) continue
    const current = findBlock(blocks, op.blockId)
    if (!current || ('checksum' in op && checksum(current) !== op.checksum))
      stale.push({ blockId: op.blockId, current })
  }
  const refusal: Refusal = { reason: 'checksum', stale }
  if (stale.length > 0) throw new DocError('stale_block', 'Some blocks have changed since they were read.', refusal)
}

/** Replaces the whole content, as a difference to the current state. Keeps blocks that did not change. */
export function replaceAllUpdate(state: Uint8Array, blocks: readonly TwigpagePartialBlock[]): Uint8Array | null {
  const list = acceptBlocks(blocks.length > 0 ? blocks : [emptyParagraph()])
  const doc = load(state)
  toPm(doc)
  return writeDiff(doc, newRoot(list))
}

/** Makes the content equal to another stored state (a version), keeping its comment marks. */
export function restoreUpdate(state: Uint8Array, versionState: Uint8Array): Uint8Array | null {
  const target = new Transform(toPm(load(versionState)))
  nameBlocks(target)
  const doc = load(state)
  toPm(doc)
  return writeDiff(doc, target.doc)
}

/** Removes blocks and returns them, for moving them to another page. */
export function extractBlocks(
  state: Uint8Array,
  blockIds: readonly string[],
): { update: Uint8Array | null; blocks: TwigpageBlock[]; totalBefore: number } {
  const doc = load(state)
  const tr = new Transform(toPm(doc))
  nameBlocks(tr)
  const all = docToBlocks(tr.doc) as TwigpageBlock[]
  const blocks: TwigpageBlock[] = []
  for (const id of blockIds) {
    const block = findBlock(all, id)
    if (!block) throw bad(`Block ${id} does not exist.`)
    blocks.push(block)
  }
  // A block inside another moved block travels with its parent.
  const top = blocks.filter((block) => !blocks.some((other) => other !== block && findBlock(other.children, block.id)))
  removeAndInsertBlocks(asTr(tr), top.map((block) => block.id) as never, [])
  return { update: writeResult(doc, tr), blocks: top, totalBefore: countBlocks(all) }
}

/** Appends blocks at the end of a page, keeping their ids. */
export function appendUpdate(state: Uint8Array, given: readonly TwigpageBlock[]): Uint8Array | null {
  const blocks = acceptBlocks<TwigpageBlock>(given)
  const doc = load(state)
  const tr = new Transform(toPm(doc))
  nameBlocks(tr)
  const existing = idsIn(tr.doc)
  for (const block of blocks)
    for (const id of [block.id, ...idsOfBlocks(block.children)])
      if (existing.has(id)) throw new DocError('conflict', `Block id ${id} already exists in the target page.`)
  insertAt(tr, rootArea(tr.doc).end, toNodes(blocks as TwigpagePartialBlock[]))
  return writeResult(doc, tr)
}

/** A document with more lines of text at its end. If the schema does not allow the document, only the lines. */
export function withLines(state: Uint8Array, lines: readonly string[]): Uint8Array {
  const blocks = lines.map((content) => ({ id: randomUUID(), type: 'paragraph' as const, content, children: [] }))
  try {
    return mergeUpdates([state, appendUpdate(state, acceptBlocks<TwigpageBlock>(blocks))!])
  } catch (error) {
    if (!isInvalidContent(error)) throw error
    return blocksToState(blocks)
  }
}

function idsOfBlocks(blocks: readonly TwigpageBlock[]): string[] {
  return blocks.flatMap((block) => [block.id, ...idsOfBlocks(block.children)])
}

// Comments ------------------------------------------------------------------------------------------------------------

/** Marks a passage of a block as commented. Returns null if the passage is not there. */
export function markCommentUpdate(
  state: Uint8Array,
  threadId: string,
  blockId: string,
  passage: { text: string; occurrence: number },
): { update: Uint8Array | null; text: string } | null {
  const doc = load(state)
  const tr = new Transform(toPm(doc))
  if (!locate(tr.doc, blockId)) return null
  const literal = { text: passage.text, objects: new Map() }
  const range = findPassages(ownText(mustFind(tr.doc, blockId)), literal)[passage.occurrence]
  if (!range) return null
  const mark = pmSchema().marks['comment']!.create({ threadId, orphan: false })
  tr.addMark(range.from, range.to, mark)
  return { update: writeDiff(doc, tr.doc), text: tr.doc.textBetween(range.from, range.to) }
}

export function unmarkCommentUpdate(state: Uint8Array, threadId: string): Uint8Array | null {
  const doc = load(state)
  const pm = toPm(doc)
  const tr = new Transform(pm)
  const type = pmSchema().marks['comment']!
  pm.descendants((node, pos) => {
    if (!node.isInline) return true
    const mark = node.marks.find((m: Mark) => m.type === type && m.attrs['threadId'] === threadId)
    if (mark) tr.removeMark(pos, pos + node.nodeSize, mark)
    return false
  })
  return tr.docChanged ? writeDiff(doc, tr.doc) : null
}

// Derived data --------------------------------------------------------------------------------------------------------

export interface PageLink {
  toPage: string
  fromBlock: string
  toBlock: string | null
  kind: 'link' | 'mention' | 'embed'
}

export interface References {
  pages: string[]
  users: string[]
  files: string[]
  databases: string[]
}

/**
 * `tp-page:<id>` (editor, imports) and `/p/<id>` or `/p/<title>-<id>`, alone or in a full address; the id with or
 * without dashes. The id is the one that ends the path, also when the title in front holds something like an id.
 */
const PAGE_HREF =
  /(?:^(?:tp-)?page:|\/p\/(?:[^/?#]*-)?)([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})(?:#([\w-]+))?(?![\w-])/i
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * An id from a document as the database stores it, or null. Documents come from browsers and agents and may hold any
 * text where an id belongs; such text must not reach a query on a uuid column, where it would fail the save or read.
 */
const asId = (value: unknown): string | null =>
  typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null

function linkedPage(href: string): { page: string; block: string | null } | null {
  const match = PAGE_HREF.exec(href)
  return match ? { page: match.slice(1, 6).join('-').toLowerCase(), block: match[6] ?? null } : null
}

type InlineItem = { type: string; props?: Record<string, unknown>; href?: string; content?: unknown }

function inlineItems(content: unknown): InlineItem[] {
  if (!content || typeof content === 'string') return []
  if (Array.isArray(content)) return content as InlineItem[]
  // Tables: rows of cells, each cell with its own inline content.
  const rows = (content as { rows?: { cells?: unknown[] }[] }).rows ?? []
  return rows.flatMap((row) =>
    (row.cells ?? []).flatMap((cell) =>
      inlineItems(Array.isArray(cell) ? cell : (cell as { content?: unknown }).content),
    ),
  )
}

/** Visits every block with its inline content, in document order. */
function eachBlock(blocks: readonly TwigpageBlock[], visit: (block: TwigpageBlock, inline: InlineItem[]) => void) {
  for (const block of blocks) {
    visit(block, inlineItems((block as { content?: unknown }).content))
    eachBlock(block.children, visit)
  }
}

/** Links from the page to other pages, for backlinks. */
export function pageLinks(blocks: readonly TwigpageBlock[]): PageLink[] {
  const links: PageLink[] = []
  const seen = new Set<string>()
  const add = (link: PageLink) => {
    const key = `${link.fromBlock}|${link.toPage}|${link.toBlock}|${link.kind}`
    if (!seen.has(key)) {
      seen.add(key)
      links.push(link)
    }
  }
  eachBlock(blocks, (block, inline) => {
    const props = block.props as Record<string, unknown>
    const database = block.type === 'databaseView' ? asId(props['databaseId']) : null
    if (database) add({ toPage: database, fromBlock: block.id, toBlock: null, kind: 'embed' })
    const card = block.type === 'bookmark' && typeof props['url'] === 'string' ? linkedPage(props['url']) : null
    if (card) add({ toPage: card.page, fromBlock: block.id, toBlock: card.block, kind: 'link' })
    for (const item of inline) {
      const mentioned = item.type === 'pageMention' ? asId(item.props?.['pageId']) : null
      if (mentioned) {
        const toBlock = item.props?.['blockId']
        add({
          toPage: mentioned,
          fromBlock: block.id,
          toBlock: typeof toBlock === 'string' && toBlock ? toBlock : null,
          kind: 'mention',
        })
      }
      if (item.type === 'link' && item.href) {
        const target = linkedPage(item.href)
        if (target) add({ toPage: target.page, fromBlock: block.id, toBlock: target.block, kind: 'link' })
      }
    }
  })
  return links
}

/** The pages that links and page mentions name, with ids as written: also an empty one or one no page can have. */
export function linkedPageIds(blocks: readonly TwigpagePartialBlock[]): string[] {
  const ids = new Set<string>()
  const visit = (list: readonly TwigpagePartialBlock[]) => {
    for (const block of list) {
      for (const item of inlineItems((block as { content?: unknown }).content)) {
        if (item.type === 'pageMention') ids.add(String(item.props?.['pageId'] ?? ''))
        const target = item.type === 'link' && item.href ? linkedPage(item.href) : null
        if (target) ids.add(target.page)
      }
      visit((block.children ?? []) as TwigpagePartialBlock[])
    }
  }
  visit(blocks)
  return [...ids]
}

/** Ids a document refers to, so that their names can be looked up before converting to Markdown. */
export function references(blocks: readonly TwigpageBlock[]): References {
  const pages = new Set<string>()
  const users = new Set<string>()
  const files = new Set<string>()
  const databases = new Set<string>()
  eachBlock(blocks, (block, inline) => {
    const props = block.props as Record<string, unknown>
    const file = typeof props['url'] === 'string' ? asId(parseFileRef(props['url'])) : null
    if (file) files.add(file)
    const database = block.type === 'databaseView' ? asId(props['databaseId']) : null
    if (database) databases.add(database)
    for (const item of inline) {
      const id = (key: string) => asId(item.props?.[key])
      const page = item.type === 'pageMention' ? id('pageId') : null
      if (page) pages.add(page)
      const user = item.type === 'userMention' ? id('userId') : null
      if (user) users.add(user)
      if (item.type === 'link' && item.href) {
        const target = linkedPage(item.href)
        if (target) pages.add(target.page)
      }
    }
  })
  return { pages: [...pages], users: [...users], files: [...files], databases: [...databases] }
}

/** Names for ids in a document, as `MarkdownNames` gives them. */
interface ShownNames {
  page?: (pageId: string) => { title: string } | undefined
  user?: (userId: string) => string | undefined
}

/** The text of a block as a reader sees it: with the names of linked pages and mentioned people. */
export function visibleText(block: TwigpageBlock, names: ShownNames): string {
  return inlineItems((block as { content?: unknown }).content)
    .map((item) => {
      const props = (item.props ?? {}) as Record<string, string>
      if (item.type === 'pageMention') return names.page?.(props['pageId'] ?? '')?.title ?? props['pageId']
      if (item.type === 'userMention') return `@${names.user?.(props['userId'] ?? '') ?? props['userId']}`
      if (item.type === 'dateMention') return props['date']
      if (item.type === 'inlineMath') return props['source']
      if (item.type === 'link') return visibleText({ content: item.content } as TwigpageBlock, names)
      return (item as { text?: string }).text ?? ''
    })
    .join('')
}

/** Ids of files the blocks use. */
export const fileIds = (blocks: readonly TwigpageBlock[]): string[] => references(blocks).files

/** Rewrites file references, for blocks copied to another page. */
export function mapFiles(blocks: readonly TwigpageBlock[], map: ReadonlyMap<string, string>): TwigpageBlock[] {
  return blocks.map((block) => {
    const props = { ...(block.props as Record<string, unknown>) }
    if (typeof props['url'] === 'string') {
      const file = parseFileRef(props['url'])
      const to = file ? map.get(file) : undefined
      if (to) props['url'] = props['url'].replace(file!, to)
    }
    return { ...block, props, children: mapFiles(block.children, map) } as TwigpageBlock
  })
}
