import type { EditResult, StaleBlockDetails } from '@twigpage/schema/api'
import { MAX_MARKDOWN_CHARS } from '@twigpage/schema/api'
import { z } from 'zod'
import { ToolError } from '../api.ts'
import { notTakenOver } from '../blocks.ts'
import { pageId, type Tool, tool } from '../define.ts'

const blockId = z.string().min(1).max(100).describe('Block id from `<!-- block <id> <checksum> -->`.')
const checksum = z
  .string()
  .regex(/^[a-f0-9]{10}$/, 'A checksum has 10 characters 0-9 and a-f, as shown after the block id.')
  .describe('Checksum from the same comment line. Proves that you saw the current block.')
const markdown = z.string().min(1).max(MAX_MARKDOWN_CHARS).describe('One or more blocks in Markdown.')
const tablePlace = (first: string) =>
  z.union([z.number().int().min(1), z.string().min(1)]).describe(`Number from 1, or the text of the ${first}.`)

const Operation = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('append'),
    markdown,
    section: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe(
        'A heading\'s id, or its text if only one heading has it ("Goals"): append at the end of its section, before the next heading of the same or a higher level.',
      ),
    parentId: blockId
      .optional()
      .describe(
        'Append nested in this block, for example in a toggle or list item, instead of at the end of the page.',
      ),
  }),
  z.strictObject({
    op: z.literal('insert'),
    after: blockId
      .nullable()
      .describe(
        'Insert as the next sibling of this block, so inside the same parent; null inserts at the very start of the page.',
      ),
    markdown,
  }),
  z.strictObject({
    op: z.literal('replace'),
    blockId,
    checksum,
    markdown,
    removeNested: z
      .boolean()
      .optional()
      .describe('Also remove the nested blocks that `markdown` does not have. By default they stay.'),
  }),
  z.strictObject({ op: z.literal('delete'), blockId, checksum }),
  z.strictObject({
    op: z.literal('replace_text'),
    blockId,
    find: z
      .string()
      .min(1)
      .describe('Occurs exactly once in the block, or in the cells of a table. Plain text or the Markdown you read.'),
    replace: z
      .string()
      .describe('Inline Markdown: **bold**, `code`, [link](https://example.com). Plain text in code blocks.'),
  }),
  z.strictObject({
    op: z.literal('set_cell'),
    blockId: blockId.describe('The table.'),
    row: tablePlace('first cell in the row; the header is row 1'),
    column: tablePlace('header of the column'),
    markdown: z
      .string()
      .max(MAX_MARKDOWN_CHARS)
      .describe('New content as inline Markdown; empty clears the cell. `{background=yellow}` in front colours it.'),
    old: z
      .string()
      .optional()
      .describe('The present text of the cell as you read it. Leave it out if the cell is empty.'),
  }),
  z.strictObject({
    op: z.literal('add_row'),
    blockId: blockId.describe('The table.'),
    after: tablePlace('first cell in the row').optional().describe('Add after this row; without it at the end.'),
    cells: z
      .array(z.string().max(MAX_MARKDOWN_CHARS))
      .max(1000)
      .describe(
        'The cells from the left as inline Markdown, as in `set_cell`: ["Pears", "3"]. Missing ones stay empty.',
      ),
  }),
  z.strictObject({
    op: z.literal('delete_row'),
    blockId: blockId.describe('The table.'),
    row: tablePlace('first cell in the row'),
    old: z
      .array(z.string().max(MAX_MARKDOWN_CHARS))
      .max(1000)
      .describe('The present text of every cell of the row from the left, as you read it; "" for an empty cell.'),
  }),
  z.strictObject({
    op: z.literal('set_props'),
    blockId,
    props: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .describe(
        'For example {"checked": true} for a to-do, {"language": "python"} for code or {"background": "yellow"}.',
      ),
  }),
  z.strictObject({
    op: z.literal('move'),
    blockId,
    after: blockId
      .nullable()
      .describe(
        'The block becomes the next sibling of this one, so it goes into the block that holds `after`. null = first on the page, or first inside parentId.',
      ),
    parentId: blockId
      .nullable()
      .optional()
      .describe(
        'The block to move into; null = the top level of the page. Together with `after`, it must be the block that directly holds `after`.',
      ),
    section: z
      .boolean()
      .optional()
      .describe('For a heading: move everything up to the next heading of the same or a higher level with it.'),
  }),
])

type Operation = z.infer<typeof Operation>

const TOGETHER = 'All operations of a call are applied together or not at all.'

/** Markdown that starts a block of its own type. Inline text keeps it as text. */
const BLOCK_START = /^\s*(?:#{1,6}\s|[-*+]\s(?:\[[ xX]\]\s)?|\d{1,9}[.)]\s|>|```|~~~|:::|\$\$)/

function refusalText(message: string, { reason, stale, markdown: current }: StaleBlockDetails): string {
  if (reason === 'text')
    return [
      `Nothing was changed: ${message}`,
      'The block as it is now:',
      '',
      current.trimEnd(),
      '',
      `Correct the operation and send the call again. ${TOGETHER}`,
    ].join('\n')
  // An id that is not on the page may also never have been a block id, such as a checksum given as one.
  const gone = stale
    .filter((entry) => !entry.current)
    .map(
      (entry) =>
        `"${entry.blockId}" is not on the page: the block was removed after you read it, or this is not a block id (the first word after "<!-- block").`,
    )
  return [
    current
      ? 'Nothing was changed: these blocks changed after you read them. Their current state:'
      : 'Nothing was changed.',
    '',
    ...(current ? [current.trimEnd(), ''] : []),
    ...gone,
    ...(gone.length ? [''] : []),
    `Check that your edit still makes sense, then repeat it with the ids and checksums of get_page. ${TOGETHER}`,
  ].join('\n')
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

function movedLine({ blockId: id, count, parentId }: EditResult['moved'][number]): string {
  const what = count > 1 ? `Section ${id} (${count} blocks)` : `Block ${id}`
  return `${what} is now ${parentId ? `inside block ${parentId}` : 'at the top level of the page'}.`
}

/** A block that holds a changed one is shown without a checksum: the rest of what is in it may have changed too. */
const HOLDER = /^ *<!-- block \S+ -->$/m

function appliedText(
  operations: readonly Operation[],
  { markdown: changed, shortened, removed, moved, unchanged }: EditResult,
): string {
  const count = operations.length
  return [
    unchanged.length === count
      ? 'Nothing changed: the page already was as the operations say.'
      : `Applied ${plural(count, 'operation')}.`,
    ...(unchanged.length < count
      ? unchanged.map((index) => `operations[${index}] (${operations[index]!.op}) changed nothing.`)
      : []),
    ...operations.flatMap((op, index) =>
      op.op === 'replace_text' && BLOCK_START.test(op.replace)
        ? [
            `operations[${index}]: "${BLOCK_START.exec(op.replace)![0].trim()}" at the start is text in this block, not Markdown for a heading, list or the like. \`replace\` with the checksum changes the type of a block.`,
          ]
        : [],
    ),
    ...moved.map(movedLine),
    ...(removed.length ? [`Removed ${plural(removed.length, 'block')}:`] : []),
    ...removed.map(({ id, type, text }) => `- ${id} (${type})${text ? `: ${text}` : ''}`),
    ...(changed
      ? [
          `New and changed blocks with their current checksums${HOLDER.test(changed) ? ' (a block without one only shows the place)' : ''}:`,
          changed.trimEnd(),
        ]
      : []),
    ...(shortened
      ? [
          '',
          'Long text, unchanged nested blocks and unchanged table rows are left out here. Read them with get_page before you replace or delete the block.',
        ]
      : []),
  ].join('\n')
}

export const editPage = tool({
  name: 'edit_page',
  title: 'Edit page content',
  description: [
    'Changes the content of a page with a list of block operations, applied together or not at all. Open editors see the change at once.',
    'Read the page with get_page (annotated) first. Every block there starts with `<!-- block <id> <checksum> -->`.',
    '`replace` and `delete` need the checksum you read: if somebody changed the block since, the edit is refused and you get the current blocks to try again. `replace_text`, `set_cell` and `delete_row` need no checksum because they check the text itself.',
    "Operations: append (end of page, of a heading's section, or of a block's children), insert (after a block; several after one block keep their order), replace, delete (with everything nested in it), replace_text (a passage), set_cell (one table cell), add_row and delete_row (one table row), set_props, move (a block; with `section: true` a heading and everything in its section).",
    '`replace` keeps the blocks nested in the block, unless `markdown` has nested blocks itself: then those take their place, and the ones you repeat unchanged keep their ids.',
    'The answer lists removed blocks and the new checksums, with long content shortened.',
  ].join('\n'),
  readOnly: false,
  destructive: true,
  input: z.strictObject({
    pageId: pageId(),
    operations: z.array(Operation).min(1).max(200),
  }),
  async run(session, input) {
    let result: EditResult
    try {
      result = await session.call<EditResult>('POST', `/pages/${input.pageId}/edits`, {
        body: { operations: input.operations },
      })
    } catch (error) {
      if (error instanceof ToolError && error.code === 'stale_block')
        throw new ToolError('stale_block', refusalText(error.message, error.details as StaleBlockDetails))
      throw error
    }
    // Replacements of text and cells are read by other rules, but their links count as well.
    const texts = input.operations.flatMap((op) => ('markdown' in op && op.op !== 'set_cell' ? op.markdown : []))
    const inline = input.operations.flatMap((op) =>
      op.op === 'set_cell' ? op.markdown : op.op === 'replace_text' ? op.replace : op.op === 'add_row' ? op.cells : [],
    )
    return [appliedText(input.operations, result), ...(await notTakenOver(session, texts, inline))].join('\n')
  },
})

export const CONTENT_TOOLS: Tool[] = [editPage]
