import { z } from 'zod'
import { Author, Icon, Id, Timestamp, Title } from './common.ts'
import { boundedTree, MAX_BLOCK_DEPTH } from './safety.ts'

export const BlockId = z.string().min(1).max(100)
/** Short fingerprint of a block with everything inside it. Changes whenever the block changes. */
export const Checksum = z.string().regex(/^[a-f0-9]{10}$/)

/** A block as agents read it. `markdown` covers the block without its children. */
export interface ContentBlock {
  id: string
  checksum: string
  type: string
  markdown: string
  children: ContentBlock[]
}
/** Unrolled to MAX_BLOCK_DEPTH levels, so that hostile nesting gives a validation error, not a stack overflow. */
export const ContentBlock = boundedTree<ContentBlock>(
  MAX_BLOCK_DEPTH,
  (below) =>
    z.object({ id: BlockId, checksum: Checksum, type: z.string(), markdown: z.string(), children: z.array(below) }),
  z.never({ error: `Blocks can be nested at most ${MAX_BLOCK_DEPTH} levels deep.` }),
)
/**
 * `markdown`: plain Markdown. `annotated`: Markdown with a comment line `<!-- block <id> <checksum> -->` before every
 * block. `blocks`: list of ContentBlock. `json`: the editor's own block objects. `outline`: only the headings.
 */
export const ContentFormat = z.enum(['markdown', 'annotated', 'blocks', 'json', 'outline'])
export type ContentFormat = z.infer<typeof ContentFormat>
/**
 * The headings in reading order, also those inside columns, toggles and other blocks. `chars` is about how long the
 * annotated Markdown is: of everything together, and of the section of each heading (the heading and what follows up to
 * the next one of the same or a higher level).
 */
export const Outline = z.object({
  chars: z.number().int(),
  headings: z.array(z.object({ id: BlockId, level: z.number().int(), text: z.string(), chars: z.number().int() })),
})
export type Outline = z.infer<typeof Outline>
export const PageContent = z.object({
  pageId: Id,
  title: Title,
  format: ContentFormat,
  markdown: z.string().optional(),
  blocks: z.array(ContentBlock).optional(),
  json: z.array(z.unknown()).optional(),
  outline: Outline.optional(),
})
export type PageContent = z.infer<typeof PageContent>

/** Longest Markdown one request may send. Converting it takes memory and time in a document worker. */
export const MAX_MARKDOWN_CHARS = 2_000_000
/** Most blocks one page may have, children included. Pages of 10,000 blocks still open and save quickly. */
export const MAX_PAGE_BLOCKS = 50_000

const body = {
  markdown: z.string().max(MAX_MARKDOWN_CHARS).optional(),
  blocks: z.array(z.unknown()).max(20_000).optional(),
}
/** A row or column of a table: its number from 1 (the first row is usually the header), or the text of its first cell. */
const TablePlace = z.union([z.number().int().min(1).max(1_000_000), z.string().min(1).max(10_000)])
export const BlockOperation = z.discriminatedUnion('op', [
  /**
   * Adds at the end of the page, at the end of a block's children (`parentId`), or at the end of a heading's section
   * (`section`: before the next heading of the same or a higher level; the heading's id, or its text if exactly one
   * heading of the page has that text). The empty paragraph of a page without content
   * is replaced. While somebody has the page open, an empty last line stays below what is added.
   */
  z.object({ op: z.literal('append'), parentId: BlockId.optional(), section: BlockId.optional(), ...body }),
  /**
   * `after: null` inserts at the very start. Blocks that earlier operations of the same request put at that place stay
   * in front, so several inserts after one block keep their order.
   */
  z.object({ op: z.literal('insert'), after: BlockId.nullable(), ...body }),
  /**
   * The first new block keeps the id, so links and comments stay. Nested blocks stay below it, unless the new content
   * has nested blocks itself: then those are everything below it. Nested blocks repeated unchanged keep their ids.
   * `removeNested` removes the nested blocks that the new content does not have.
   */
  z.object({
    op: z.literal('replace'),
    blockId: BlockId,
    checksum: Checksum,
    removeNested: z.boolean().optional(),
    ...body,
  }),
  z.object({ op: z.literal('delete'), blockId: BlockId, checksum: Checksum }),
  /**
   * Changes single properties, such as `checked` of a to-do or `language` of a code block. The names Markdown has for
   * them (`background` for `backgroundColor`) work too.
   */
  z.object({
    op: z.literal('set_props'),
    blockId: BlockId,
    props: z
      .record(z.string().max(100), z.union([z.string().max(100_000), z.number(), z.boolean()]))
      .refine((props) => Object.keys(props).length <= 100, 'At most 100 properties at once.'),
  }),
  /**
   * `find` must occur exactly once in the text of the block, or of one cell of a table: as plain text, or as the
   * Markdown of the passage. `replace` is Markdown within one block (plain text in code). Styles and links of the whole
   * passage stay unless `find` named them. Needs no checksum, because it checks the text itself.
   */
  z.object({
    op: z.literal('replace_text'),
    blockId: BlockId,
    find: z.string().min(1).max(1_000_000),
    replace: z.string().max(MAX_MARKDOWN_CHARS),
  }),
  /**
   * Writes one cell of a table. Without `old` the cell must be empty; otherwise `old` is the text it has now. Needs no
   * checksum, so several callers can fill different cells at once.
   */
  z.object({
    op: z.literal('set_cell'),
    blockId: BlockId,
    row: TablePlace,
    column: TablePlace,
    markdown: z.string().max(MAX_MARKDOWN_CHARS),
    old: z.string().max(MAX_MARKDOWN_CHARS).optional(),
  }),
  /**
   * Adds a row to a table: after the row `after` (its number or the text of its first cell), or else at the end.
   * `cells` are the new cells from the left, as inline Markdown like in `set_cell`; cells left out stay empty. Needs no
   * checksum. Tables with cells that span several rows are refused: `replace` the table instead.
   */
  z.object({
    op: z.literal('add_row'),
    blockId: BlockId,
    after: TablePlace.optional(),
    cells: z.array(z.string().max(MAX_MARKDOWN_CHARS)).max(1_000),
  }),
  /**
   * Removes a row of a table. `old` has the present text of each of its cells from the left, as for `set_cell` ('' for
   * an empty cell): if one of them differs, the row is not removed. Needs no checksum.
   */
  z.object({
    op: z.literal('delete_row'),
    blockId: BlockId,
    row: TablePlace,
    old: z.array(z.string().max(MAX_MARKDOWN_CHARS)).max(1_000),
  }),
  /**
   * The block becomes the next sibling of `after`, so it goes into the block that holds `after`. `after: null` with
   * `parentId` = first child, without `parentId` (or with `parentId: null`) = first block of the page. With both,
   * `after` must be directly inside `parentId`; `parentId: null` means the top level of the page. A heading goes into a
   * list item only if `parentId` names it. `section` moves a heading with everything up to the next heading of the same
   * or a higher level.
   */
  z.object({
    op: z.literal('move'),
    blockId: BlockId,
    after: BlockId.nullable(),
    parentId: BlockId.nullable().optional(),
    section: z.boolean().optional(),
  }),
])
export type BlockOperation = z.infer<typeof BlockOperation>
/** All operations are applied together or not at all. */
export const EditContent = z.object({ operations: z.array(BlockOperation).min(1).max(500) })
export type EditContent = z.infer<typeof EditContent>
export const EditResult = z.object({
  pageId: Id,
  /** New or changed blocks with their current checksums. */
  blocks: z.array(ContentBlock),
  /**
   * The same blocks as annotated Markdown, at their place: the page reduced to them and the blocks that hold them, which
   * have no checksum here (`<!-- block <id> -->`). Long text, unchanged table rows and unchanged nested blocks are left out.
   */
  markdown: z.string(),
  /** Whether `markdown` leaves out something of the changed blocks. */
  shortened: z.boolean(),
  /** Every block that is no longer on the page, with the start of its text. */
  removed: z.array(z.object({ id: BlockId, type: z.string(), text: z.string() })),
  /** Blocks that were moved, and the block that holds them now; null is the top level. A section counts its blocks. */
  moved: z.array(z.object({ blockId: BlockId, count: z.number().int(), parentId: BlockId.nullable() })),
  /** Operations, by their index from 0, that changed nothing because the page already was as they say. */
  unchanged: z.array(z.number().int()),
})
export type EditResult = z.infer<typeof EditResult>
/**
 * `details` of a `stale_block` error. `current` is null if the block no longer exists. `reason`: `checksum` if blocks
 * changed since they were read, `text` if a block does not hold the text an operation named.
 */
export const StaleBlockDetails = z.object({
  reason: z.enum(['checksum', 'text']),
  stale: z.array(z.object({ blockId: BlockId, current: ContentBlock.nullable() })),
  /** The current blocks as annotated Markdown. */
  markdown: z.string(),
})
export type StaleBlockDetails = z.infer<typeof StaleBlockDetails>
export const MoveBlocksToPage = z.object({ blockIds: z.array(BlockId).min(1).max(500), targetPageId: Id })

export const VersionKind = z.enum(['auto', 'named', 'before_restore', 'before_import', 'before_agent'])
export type VersionKind = z.infer<typeof VersionKind>
export const PageVersion = z.object({
  id: Id,
  pageId: Id,
  createdAt: Timestamp,
  kind: VersionKind,
  name: z.string().nullable(),
  title: Title,
  icon: Icon,
  /** Everyone who changed something since the version before. */
  authors: z.array(Author),
  sizeBytes: z.number().int(),
})
export type PageVersion = z.infer<typeof PageVersion>
export const CreateVersion = z.object({ name: z.string().trim().min(1).max(200) })
export const RenameVersion = z.object({ name: z.string().trim().min(1).max(200).nullable() })
