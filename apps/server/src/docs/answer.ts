import { createHash } from 'node:crypto'
import type { EditResult } from '@twigpage/schema/api'
import type { TwigpageBlock } from '@twigpage/schema/editor'
import { blocksToText } from '@twigpage/schema/markdown'
import { canonical, checksum, type OperationResult, propSpecs } from './ydoc.ts'

/**
 * What an edit did to a page: the part of it the caller gets to see, and what the rule for versions needs to know.
 * Works on block objects only.
 */

/** A block with the number it shows, if it is a numbered item. The number depends on the items before it. */
export interface Numbered {
  block: TwigpageBlock
  number: number | null
}

export interface EditAnswer {
  /** The topmost new or changed blocks, complete. */
  changed: Numbered[]
  /** The page reduced to new and changed blocks and the blocks that hold them, with shortened content. */
  shown: TwigpageBlock[]
  /** Checksums of the new and changed blocks. */
  checksums: Record<string, string>
  shortened: boolean
  removed: EditResult['removed']
  moved: EditResult['moved']
  unchanged: number[]
}

/** The text of one block, as a fingerprint. */
export interface Written {
  id: string
  hash: string
}

/** Text that an edit wrote. `based`: fingerprint of the text it extended without losing any of it. */
export interface Rewritten extends Written {
  based: string | null
}

export interface EditedText {
  /** Text that is gone or overwritten, as it was before. */
  lost: Written[]
  rewritten: Rewritten[]
}

const byId = (blocks: readonly TwigpageBlock[], into = new Map<string, TwigpageBlock>()) => {
  for (const block of blocks) {
    into.set(block.id, block)
    byId(block.children, into)
  }
  return into
}

/** The numbers of sibling blocks, counted like the Markdown writer does. */
export function numbers(siblings: readonly TwigpageBlock[]): (number | null)[] {
  let last = 0
  return siblings.map((block) => {
    if (block.type !== 'numberedListItem') {
      last = 0
      return null
    }
    last = block.props.start ?? last + 1
    return last
  })
}

/** The block with its number written into it, for showing it without the items before it. */
export const withNumber = ({ block, number }: Numbered): TwigpageBlock =>
  number === null ? block : ({ ...block, props: { ...block.props, start: number } } as TwigpageBlock)

/** A block of a page with its number. */
export function numberedBlock(blocks: readonly TwigpageBlock[], id: string): Numbered | null {
  const index = blocks.findIndex((block) => block.id === id)
  if (index >= 0) return { block: blocks[index]!, number: numbers(blocks)[index]! }
  for (const block of blocks) {
    const inner = numberedBlock(block.children, id)
    if (inner) return inner
  }
  return null
}

const own = (block: TwigpageBlock): string => canonical([block.type, block.props, block.content ?? null])

// What the caller sees ------------------------------------------------------------------------------------------------

/** Longest text shown of a block. The caller knows what it sent itself; that only has to be recognised. */
const MAX_TEXT = 500
const MAX_KNOWN_TEXT = 120

/** The page reduced to the blocks that `isChanged` names and the blocks that hold them. */
function reduce(
  after: readonly TwigpageBlock[],
  before: ReadonlyMap<string, TwigpageBlock>,
  isChanged: (block: TwigpageBlock, old: TwigpageBlock | undefined) => boolean,
  isSent: (id: string) => boolean,
) {
  const changed: Numbered[] = []
  const checksums: Record<string, string> = {}
  const parents = new Map<string, string>()
  let shortened = false

  const show = (siblings: readonly TwigpageBlock[], parent: string | null, inChanged: boolean): TwigpageBlock[] => {
    const counted = numbers(siblings)
    return siblings.flatMap((block, index) => {
      if (parent !== null) parents.set(block.id, parent)
      const old = before.get(block.id)
      const changes = isChanged(block, old)
      const numbered = { block, number: counted[index]! }
      if (changes && !inChanged) changed.push(numbered)
      const children = show(block.children, block.id, inChanged || changes)
      if (!changes && children.length === 0) return []
      const known = !changes || isSent(block.id)
      const { content, props, cut } = shorten(block, old, known ? MAX_KNOWN_TEXT : MAX_TEXT)
      if (changes) {
        checksums[block.id] = checksum(block)
        shortened ||= cut || children.length < block.children.length
      }
      const short = { ...block, props, children, ...(block.content === undefined ? {} : { content }) } as TwigpageBlock
      return [withNumber({ block: short, number: numbered.number })]
    })
  }
  const shown = show(after, null, false)
  return { changed, shown, checksums, shortened, parents }
}

export function editAnswer(result: OperationResult): EditAnswer {
  const before = byId(result.before)
  const { parents, ...shown } = reduce(
    result.after,
    before,
    (block, old) => result.touched.has(block.id) || !old || (old !== block && own(old) !== own(block)),
    (id) => result.sent.has(id),
  )
  const after = byId(result.after)
  return {
    ...shown,
    removed: [...before.values()]
      .filter((block) => !after.has(block.id))
      .map((block) => ({ id: block.id, type: block.type, text: startOf(block) })),
    moved: result.moved
      .filter(([id]) => after.has(id!))
      .map(([id, ...rest]) => ({ blockId: id!, count: 1 + rest.length, parentId: parents.get(id!) ?? null })),
    unchanged: result.unchanged,
  }
}

/**
 * The same answer for the state that was stored, when others changed the page between computing the edit and storing
 * it: the blocks it names as they are now, with their checksums now. A block that somebody removed meanwhile is left
 * out; removed and moved blocks stay as the edit did them.
 */
export function restate(answer: EditAnswer, stored: readonly TwigpageBlock[]): EditAnswer {
  const { changed, shown, checksums, shortened } = reduce(
    stored,
    new Map(),
    (block) => block.id in answer.checksums,
    () => false,
  )
  return { ...answer, changed, shown, checksums, shortened }
}

const REMOVED_TEXT = 60

function startOf(block: TwigpageBlock): string {
  const text = blocksToText([{ ...block, children: [] }])
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > REMOVED_TEXT ? `${clip(text, REMOVED_TEXT)}…` : text
}

/** Not in the middle of a character that takes two units, such as an emoji. */
const clip = (text: string, length: number): string => text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '')

type Item = { type: string; text?: string; content?: unknown }
type Row = { cells: unknown[] }

function shorten(block: TwigpageBlock, old: TwigpageBlock | undefined, max: number) {
  let cut = false
  const props = Object.fromEntries(
    Object.entries(block.props).map(([key, value]) => {
      if (typeof value !== 'string' || value.length <= max) return [key, value]
      cut = true
      return [key, `${clip(value, max)}…`]
    }),
  )
  const content = block.content as unknown
  if (Array.isArray(content)) {
    const short = shortInline(content as Item[], max)
    return { props, content: short, cut: cut || short !== content }
  }
  const rows = (content as { rows?: Row[] } | undefined)?.rows
  if (!rows) return { props, content, cut }
  // Of a changed table, the first row (it names the columns) and the rows that are new. A new table is all new: the
  // caller needs its rows to fill its cells.
  const known = new Set((((old?.content as { rows?: Row[] } | undefined)?.rows ?? []) as Row[]).map(canonical))
  const kept = rows.filter((row, index) => index === 0 || !known.has(canonical(row)))
  const short = kept.map((row) => ({ cells: row.cells.map((cell) => shortCell(cell as Item, max)) }))
  cut ||= kept.length < rows.length || short.some((row, r) => row.cells.some((cell, c) => cell !== kept[r]!.cells[c]))
  return { props, content: { ...(content as object), rows: short }, cut }
}

function shortCell(cell: Item, max: number): Item {
  if (!Array.isArray(cell.content)) return cell
  const content = shortInline(cell.content as Item[], max)
  return content === cell.content ? cell : { ...cell, content }
}

function shortInline(items: Item[], max: number): Item[] {
  let left = max
  const kept: Item[] = []
  for (const item of items) {
    const parts = item.type === 'link' && Array.isArray(item.content) ? (item.content as Item[]) : [item]
    const length = parts.reduce((sum, part) => sum + (part.text?.length ?? 1), 0)
    if (length <= left) {
      kept.push(item)
      left -= length
      continue
    }
    if (item.type === 'text') kept.push({ ...item, text: clip(item.text!, left) })
    return [...kept, { type: 'text', text: ' …', styles: {} } as Item]
  }
  return items
}

// What the edit did to text people wrote ------------------------------------------------------------------------------

/**
 * Everything a person writes in a block, without its looks: the text with addresses, mentions and formulas, and
 * properties such as a caption or an address. Those are empty by default; a colour or a level is not.
 */
export function writtenIn(block: TwigpageBlock): string {
  const specs = propSpecs(block.type)
  const props = Object.entries(block.props as Record<string, unknown>)
    .filter(([key, value]) => specs[key]?.default === '' && value !== '')
    .map(([key, value]) => `${key}: ${String(value)}`)
  const rows = (block.content as { rows?: Row[] } | undefined)?.rows
  const cells = rows?.map((row) => row.cells.map((cell) => inline((cell as { content?: unknown }).content)).join('\t'))
  return [...props.sort(), ...(cells ?? [inline(block.content)])].join('\n')
}

function inline(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : ''
  return (content as (Item & { href?: string })[])
    .map((item) => {
      if (item.type === 'text') return item.text ?? ''
      return item.type === 'link' ? `[${inline(item.content)}](${item.href})` : canonical(item)
    })
    .join('')
}

const fingerprint = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16)
const NOTHING = fingerprint('')
export const writtenHash = (block: TwigpageBlock): string => fingerprint(writtenIn(block))

/** Whether `after` is `before` with something added in at most one place, so that nothing of it is gone. */
function extendsText(before: string, after: string): boolean {
  const shared = Math.min(before.length, after.length)
  let start = 0
  while (start < shared && before[start] === after[start]) start++
  let end = 0
  while (end < shared - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++
  return start + end === before.length
}

export function editedText(before: readonly TwigpageBlock[], after: readonly TwigpageBlock[]): EditedText {
  const now = byId(after)
  const lost: Written[] = []
  const extended = new Map<string, string>()
  const old = byId(before)
  for (const [id, block] of old) {
    const next = now.get(id)
    if (next === block) continue
    const text = writtenIn(block)
    if (extendsText(text, next ? writtenIn(next) : '')) extended.set(id, fingerprint(text))
    else lost.push({ id, hash: fingerprint(text) })
  }
  const rewritten = [...now]
    .map(([id, block]) => ({ id, block, hash: old.get(id) === block ? '' : writtenHash(block) }))
    .filter(({ id, hash }) => hash !== '' && hash !== extended.get(id))
    .map(({ id, hash }) => ({ id, hash, based: extended.get(id) ?? null }))
    .map((text) => (text.based === NOTHING ? { ...text, based: null } : text))
  return { lost, rewritten }
}
