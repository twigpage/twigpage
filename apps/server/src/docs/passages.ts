import { blockToNode } from '@blocknote/core'
import type { TwigpagePartialBlock } from '@twigpage/schema/editor'
import { Fragment, type Mark, type Node as PmNode, type Schema } from 'prosemirror-model'
import type { Transform } from 'prosemirror-transform'
import { bad } from './errors.ts'

/** Text inside blocks: finding a passage or a table cell, and writing inline Markdown there. Used by `ydoc.ts`. */

export interface Located {
  node: PmNode
  pos: number
}

/** The text of a paragraph or of one table cell. `start` is the position of its content in the document. */
export interface TextPart {
  node: PmNode
  start: number
  cell: Located | null
}

export interface Passage {
  part: TextPart
  from: number
  to: number
}

/** Stands for a mention, formula or line break, so that plain text cannot match across one. */
const OBJECT_CHAR = '￼'
const BREAK = 'break'

export interface InlineText {
  /** One character per position in the content, so an offset in the text is an offset in the content. */
  text: string
  /** What the placeholders stand for, by offset. */
  objects: ReadonlyMap<number, string>
}

export function inlineText(content: PmNode | Fragment): InlineText {
  let text = ''
  const objects = new Map<number, string>()
  content.forEach((child) => {
    if (child.isText) {
      text += child.text!
      return
    }
    objects.set(text.length, child.type.name === 'hardBreak' ? BREAK : JSON.stringify([child.type.name, child.attrs]))
    text += OBJECT_CHAR.repeat(child.nodeSize)
  })
  return { text, objects }
}

/** Typed text. In inline content its line breaks are objects. */
const typed = (text: string, inline: boolean): InlineText => ({
  text: inline ? text.replaceAll('\n', OBJECT_CHAR) : text,
  objects: new Map(inline ? [...text.matchAll(/\n/g)].map((match) => [match.index, BREAK]) : []),
})

/** The parts of a block that hold text: one for most blocks, one for each cell of a table, none for an image. */
export function textParts(block: Located): TextPart[] {
  const content = block.node.firstChild
  if (block.node.type.name !== 'blockContainer' || !content) return []
  const start = block.pos + 2
  if (content.isTextblock) return [{ node: content, start, cell: null }]
  const parts: TextPart[] = []
  let cell: Located | null = null
  content.descendants((node, pos) => {
    if (node.isTextblock) parts.push({ node, start: start + pos + 1, cell })
    else cell = { node, pos: start + pos }
    return !node.isTextblock
  })
  return parts
}

export function findPassages(parts: readonly TextPart[], find: InlineText): Passage[] {
  const found: Passage[] = []
  for (const part of parts) {
    const { text, objects } = inlineText(part.node)
    for (let at = text.indexOf(find.text); at !== -1; at = text.indexOf(find.text, at + 1)) {
      const from = part.start + at
      if ([...find.objects].every(([offset, object]) => objects.get(at + offset) === object))
        found.push({ part, from, to: from + find.text.length })
    }
  }
  return found
}

/** Code and formulas hold plain text only; Markdown means nothing in them. */
const isPlain = (part: TextPart): boolean => part.node.type.spec.content === 'text*'

// Styles --------------------------------------------------------------------------------------------------------------

const isLink = (mark: Mark): boolean => mark.type.name === 'link'

/**
 * Inline code has no other style beside it, and no address. It wins over other styles, such as bold code in Markdown,
 * but an address is more than a look: a link on code stays a link.
 */
function compatible(marks: readonly Mark[]): readonly Mark[] {
  const wanted = marks.some(isLink) ? marks.filter((mark) => mark.type.name !== 'code') : marks
  return wanted.reduce<readonly Mark[]>((set, mark) => mark.addToSet(set), [])
}

/** The same content with only such styles together as the schema allows. */
export function withCompatibleMarks(content: Fragment): Fragment {
  const nodes: PmNode[] = []
  content.forEach((node) => {
    if (node.isInline) nodes.push(node.marks.length > 1 ? node.mark(compatible(node.marks)) : node)
    else nodes.push(node.isLeaf ? node : node.copy(withCompatibleMarks(node.content)))
  })
  return Fragment.from(nodes)
}

/** How each position of inline content looks: where it links to, and its styles. Comments do not count. */
function looksOf(content: PmNode | Fragment): { href: string | null; styles: string }[] {
  const looks: { href: string | null; styles: string }[] = []
  content.forEach((node) => {
    const link = node.marks.find(isLink)
    const styles = node.marks.filter((mark) => !isLink(mark) && mark.type.name !== 'comment')
    const look = {
      href: link ? String(link.attrs['href']) : null,
      styles: JSON.stringify(styles.map((mark) => [mark.type.name, mark.attrs])),
    }
    for (let i = 0; i < node.nodeSize; i++) looks.push(look)
  })
  return looks
}

/** The addresses in the content, each with its text. */
function linksOf(content: PmNode | Fragment): string {
  const links: { href: unknown; text: string }[] = []
  let href: unknown
  content.forEach((node) => {
    const previous = href
    href = node.marks.find(isLink)?.attrs['href']
    if (href === undefined) return
    if (href === previous) links.at(-1)!.text += node.text ?? ''
    else links.push({ href, text: node.text ?? '' })
  })
  return JSON.stringify(links.map((link) => [link.href, link.text.trim()]))
}

// Markdown ------------------------------------------------------------------------------------------------------------

/** Text with one of these may be Markdown; anything else means itself and needs no parser. */
const MARKUP = /[\\`*_~<[\]$:&@\n]|www\./

export interface ParsedText {
  content: Fragment
  /** Properties of a table cell that the text names in front, such as `{background=yellow}`. */
  cellProps: Record<string, string>
}

/** Reads inline Markdown; null if it is more than text within one block. */
export type ParseInline = (markdown: string) => ParsedText | null

type ToBlocks = (markdown: string) => TwigpagePartialBlock[]

/** The content of a paragraph with these inline items. */
const inlineContent = (content: unknown, schema: Schema): Fragment =>
  withCompatibleMarks(blockToNode({ type: 'paragraph', content } as never, schema).firstChild!.content)

/** Reads the text without the spaces around it, which Markdown would drop, and puts them back. */
function keepingSpaces(markdown: string, schema: Schema, read: (core: string) => Fragment | null): Fragment | null {
  const [, before, core, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(markdown)!
  const space = (text: string | undefined) => (text ? Fragment.from(schema.text(text)) : Fragment.empty)
  const content = read(core!)
  return content && space(before).append(content).append(space(after))
}

/** Inline Markdown as inline content, or null if it is more than text within one block. */
export function inlineMarkdown(markdown: string, schema: Schema, toBlocks: ToBlocks): ParsedText | null {
  if (markdown === '') return { content: Fragment.empty, cellProps: {} }
  if (!MARKUP.test(markdown)) return { content: Fragment.from(schema.text(markdown)), cellProps: {} }
  const content = keepingSpaces(markdown, schema, (core) => {
    // The bracket keeps the start of the text from being read as a list, a heading or another block.
    const blocks = toBlocks(`(${core}`)
    const [first] = blocks
    if (blocks.length !== 1 || first!.type !== 'paragraph' || first!.children?.length) return null
    const all = inlineContent(first!.content, schema)
    return all.firstChild?.text?.startsWith('(') ? all.cut(1) : null
  })
  return content && { content, cellProps: {} }
}

interface TableContent {
  rows?: { cells: { props: Record<string, string>; content: unknown }[] }[]
}

/** What Markdown calls the properties of a table cell. */
const CELL_PROPS: Record<string, string> = {
  align: 'textAlignment',
  text: 'textColor',
  background: 'backgroundColor',
}

/**
 * The text of a table cell, written as in the row of a Markdown table: `|` has a backslash before it, also in code and
 * formulas, and properties of the cell are in front.
 */
export function cellMarkdown(markdown: string, schema: Schema, toBlocks: ToBlocks): ParsedText | null {
  const prefix = /^\s*(\{[^{}\n]*\})/.exec(markdown)?.[1]
  if (markdown.includes('\n') || (prefix === undefined && !markdown.includes('\\|')))
    return inlineMarkdown(markdown, schema, toBlocks)
  let cellProps: Record<string, string> = {}
  const content = keepingSpaces(markdown, schema, (core) => {
    const [table] = toBlocks(`| x |\n| --- |\n| ${core.replace(/(?<!\\)\|/g, '\\|')} |`)
    const rows = (table?.content as TableContent | undefined)?.rows
    const cell = rows?.[1]?.cells[0]
    if (!cell) return null
    const read = inlineContent(cell.content, schema)
    // What is not the prefix of a cell is text.
    if (prefix !== undefined && !read.firstChild?.text?.startsWith(prefix))
      cellProps = Object.fromEntries(
        Object.entries(CELL_PROPS)
          .filter(([name]) => new RegExp(`[{\\s]${name}=`).test(prefix))
          .map(([, name]) => [name, cell.props[name]!]),
      )
    return read
  })
  return content && { content, cellProps }
}

/** Whether content is the text a caller means, given as it is or as Markdown. Spaces around it do not count. */
export function sameText(content: PmNode, given: string, parse: ParseInline): boolean {
  const { text, objects } = inlineText(content)
  if (objects.size === 0 && text.trim() === given.trim()) return true
  const parsed = parse(given)?.content ?? Fragment.empty
  const read = inlineText(parsed)
  return (
    text.trim() === read.text.trim() &&
    String([...objects.values()]) === String([...read.objects.values()]) &&
    linksOf(content) === linksOf(parsed)
  )
}

export interface FoundText {
  passages: Passage[]
  /** The caller named styles, links or cell properties in the text. */
  markup: boolean
  cellProps: Record<string, string>
}

/**
 * The passages that `find` names: as it is, or else read as Markdown, the way a caller sees the text. Then links must
 * have the same address, because the caller has not seen another one. Of several passages, those that look the same
 * count.
 */
export function findText(block: Located, find: string, parse: ParseInline): FoundText {
  const parts = textParts(block)
  const literal = parts.flatMap((part) => findPassages([part], typed(find, !isPlain(part))))
  if (literal.length > 0) return { passages: literal, markup: false, cellProps: {} }
  const { content, cellProps } = parse(find) ?? { content: Fragment.empty, cellProps: {} }
  const named = Object.entries(cellProps)
  if (content.size === 0) return { passages: [], markup: false, cellProps }
  const all = findPassages(
    parts.filter((part) => !isPlain(part)),
    inlineText(content),
  ).filter(
    ({ part, from }) =>
      named.length === 0 ||
      (from === part.start && named.every(([name, value]) => part.cell?.node.attrs[name] === value)),
  )
  const wanted = looksOf(content)
  // Without styles and links, only characters were escaped.
  if (named.length === 0 && wanted.every(({ href, styles }) => href === null && styles === '[]'))
    return { passages: all, markup: false, cellProps }
  const matches = (same: (a: (typeof wanted)[number], b: (typeof wanted)[number]) => boolean) => (found: Passage) => {
    const looks = looksOf(found.part.node).slice(found.from - found.part.start, found.to - found.part.start)
    return looks.every((look, index) => same(look, wanted[index]!))
  }
  const linked = all.filter(matches((a, b) => a.href === b.href))
  const alike = linked.length > 1 ? linked.filter(matches((a, b) => a.styles === b.styles)) : []
  return { passages: alike.length > 0 ? alike : linked, markup: true, cellProps }
}

/**
 * Puts inline Markdown in place of a passage. Styles and links of the whole passage stay, unless the caller named them
 * in the text to find (`markup`); then only what the new text says counts. Comments on any part of it stay on it.
 * Returns false if the Markdown is more than text within one block.
 */
export function replacePassage(
  tr: Transform,
  { part, from, to }: Passage,
  markdown: string,
  markup: boolean,
  parse: ParseInline,
): boolean {
  const all: (readonly Mark[])[] = []
  part.node.nodesBetween(from - part.start, to - part.start, (node) => void all.push(node.marks))
  const shared = (all[0] ?? []).filter((mark) => all.every((marks) => mark.isInSet(marks)))
  const comments = all.flat().filter((mark) => mark.type.name === 'comment')
  const literal = isPlain(part) || (!markup && shared.some((mark) => mark.type.name === 'code'))
  const plain = part.cell ? markdown.replaceAll('\\|', '|') : markdown
  const parsed =
    literal && markdown !== ''
      ? { content: Fragment.from(tr.doc.type.schema.text(plain)), cellProps: {} }
      : parse(markdown)
  if (!parsed) return false
  const kept = markup ? comments : [...shared, ...comments]
  const nodes: PmNode[] = []
  parsed.content.forEach((node) => {
    const inherited = node.isText ? kept : comments
    // The marks of the new text come last, so they win over inherited ones that exclude them.
    nodes.push(node.mark(compatible([...inherited, ...node.marks])))
  })
  if (nodes.length === 0) tr.delete(from, to)
  else tr.replaceWith(from, to, nodes)
  if (part.cell) setCellProps(tr, part.cell, parsed.cellProps)
  return true
}

/** The position of a cell stays the same when its text changes. */
export function setCellProps(tr: Transform, cell: Located, props: Record<string, string>): void {
  for (const [name, value] of Object.entries(props)) tr.setNodeAttribute(cell.pos, name, value)
}

// Table cells ---------------------------------------------------------------------------------------------------------

export interface Cell {
  row: number
  column: number
  /** Place among the cells of its row: merged cells above or beside it make this differ from the column. */
  index: number
  rowspan: number
  colspan: number
  text: string
  part: TextPart & { cell: Located }
  empty: boolean
}

const covers = (cell: Cell, row: number, column: number): boolean =>
  cell.row <= row && row < cell.row + cell.rowspan && cell.column <= column && column < cell.column + cell.colspan

/** All cells with the row and column where they start, from 0. A merged cell covers several places. */
function tableCells(table: Located): Cell[] {
  const cells: Cell[] = []
  const tall: Cell[] = []
  const rowsStart = table.pos + 2
  table.node.firstChild!.forEach((rowNode, rowOffset, row) => {
    let column = 0
    rowNode.forEach((node, offset, index) => {
      for (let above = tall.find((cell) => covers(cell, row, column)); above; ) {
        column = above.column + above.colspan
        above = tall.find((cell) => covers(cell, row, column))
      }
      const colspan = Math.max(1, Number(node.attrs['colspan']) || 1)
      const rowspan = Math.max(1, Number(node.attrs['rowspan']) || 1)
      // Into the row, into the cell, into its paragraph.
      const pos = rowsStart + rowOffset + 1 + offset
      const part = { node: node.firstChild!, start: pos + 1 + 1, cell: { node, pos } }
      const { text } = inlineText(part.node)
      const empty = node.childCount === 1 && text.trim() === ''
      const cell = { row, column, index, rowspan, colspan, text, part, empty }
      cells.push(cell)
      if (rowspan > 1) tall.push(cell)
      column += colspan
    })
  })
  return cells
}

const excerpt = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

/** Position of a row or column that the caller gave as a number from 1 or as the whole text of its first cell. */
function place(what: 'row' | 'column', given: number | string, firsts: Cell[], parse: ParseInline): number {
  if (typeof given === 'number') return given - 1
  const found = firsts.filter((cell) => sameText(cell.part.node, given, parse))
  if (found.length === 1) return found[0]![what]
  const first = what === 'row' ? 'first cell' : 'header'
  if (found.length > 1)
    throw bad(
      `${found.length} ${what}s have "${excerpt(given, 60)}" as their ${first}: give the number of the ${what} instead (${found.map((cell) => cell[what] + 1).join(', ')}).`,
    )
  const names = firsts.slice(0, 50).map((cell) => `${cell[what] + 1} "${excerpt(cell.text.trim(), 40)}"`)
  throw bad(
    `No ${what} has "${excerpt(given, 60)}" as its whole ${first}. Give the whole text or the number; the ${what}s are ${names.join(', ')}.`,
  )
}

/** A row of a table, from 0, by its number from 1 or the whole text of its first cell. */
export function findRow(table: Located, given: number | string, parse: ParseInline): number {
  const cells = tableCells(table)
  const row = place(
    'row',
    given,
    cells.filter((cell) => cell.column === 0),
    parse,
  )
  const count = table.node.firstChild!.childCount
  if (row >= count) throw bad(`The table has ${count} rows; there is no row ${row + 1}.`)
  return row
}

export interface TableShape {
  /** Rows of the table node, with their position and their cells from the left. */
  rows: { pos: number; node: PmNode; cells: Cell[] }[]
  columns: number
  /** Some cell spans several rows: a row cannot be added or removed without changing it. */
  tall: boolean
}

export function tableShape(table: Located): TableShape {
  const cells = tableCells(table)
  const rows: TableShape['rows'] = []
  let pos = table.pos + 2
  table.node.firstChild!.forEach((node, _offset, index) => {
    rows.push({ pos, node, cells: cells.filter((cell) => cell.row === index) })
    pos += node.nodeSize
  })
  return {
    rows,
    columns: Math.max(0, ...cells.map((cell) => cell.column + cell.colspan)),
    tall: cells.some((cell) => cell.rowspan > 1),
  }
}

/** The cell at a row and column, from 0. */
export const cellAt = (table: Located, row: number, column: number, cells = tableCells(table)): Cell | null =>
  cells.find((cell) => covers(cell, row, column)) ?? null

/** One cell of a table, by the number or the first cell of its row and column. */
export function findCell(table: Located, row: number | string, column: number | string, parse: ParseInline): Cell {
  const cells = tableCells(table)
  const inFirstColumn = cells.filter((cell) => cell.column === 0)
  const inFirstRow = cells.filter((cell) => cell.row === 0)
  const atRow = place('row', row, inFirstColumn, parse)
  const atColumn = place('column', column, inFirstRow, parse)
  const found = cellAt(table, atRow, atColumn, cells)
  if (found) return found
  const columns = Math.max(0, ...cells.map((cell) => cell.column + cell.colspan))
  throw bad(
    `The table has ${table.node.firstChild!.childCount} rows and ${columns} columns; there is no cell in row ${atRow + 1}, column ${atColumn + 1}.`,
  )
}
