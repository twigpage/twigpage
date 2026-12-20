/**
 * Blocks as importers produce them: the partial block format of the editor (`TwigpagePartialBlock`), written out as plain
 * types. Importers know nothing about the editor library; the server checks every document against the real schema when
 * it stores it.
 */

export interface TextStyles {
  bold?: true
  italic?: true
  underline?: true
  strike?: true
  code?: true
  textColor?: string
  backgroundColor?: string
}

export interface StyledText {
  type: 'text'
  text: string
  styles: TextStyles
}

export interface LinkContent {
  type: 'link'
  href: string
  content: StyledText[]
}

export interface CustomInline {
  type: 'pageMention' | 'userMention' | 'dateMention' | 'inlineMath'
  props: Record<string, string>
}

export type InlineContent = StyledText | LinkContent | CustomInline

export interface TableCell {
  type: 'tableCell'
  props: { backgroundColor?: string; textColor?: string; colspan?: number; rowspan?: number }
  content: InlineContent[]
}

export interface TableContent {
  type: 'tableContent'
  headerRows?: number
  headerCols?: number
  columnWidths?: (number | undefined)[]
  rows: { cells: TableCell[] }[]
}

export type BlockProps = Record<string, string | number | boolean>

export interface ImportBlock {
  id?: string
  type: string
  props?: BlockProps
  /** Inline content, plain text for code-like blocks, or a table. */
  content?: InlineContent[] | string | TableContent
  children?: ImportBlock[]
}

export const text = (value: string, styles: TextStyles = {}): StyledText => ({ type: 'text', text: value, styles })

/** Everything a person can read in the inline content, for checks and short excerpts. */
export function inlineText(content: ImportBlock['content']): string {
  if (content === undefined) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content))
    return content.rows.map((row) => row.cells.map((c) => inlineText(c.content)).join(' | ')).join('\n')
  return content
    .map((item) => {
      if (item.type === 'text') return item.text
      if (item.type === 'link') return item.content.map((c) => c.text).join('')
      if (item.type === 'inlineMath') return item.props['source'] ?? ''
      if (item.type === 'dateMention') return item.props['date'] ?? ''
      return ''
    })
    .join('')
}

/** Calls `visit` for every block, children after their parent. */
export function walkBlocks(blocks: readonly ImportBlock[], visit: (block: ImportBlock) => void): void {
  for (const block of blocks) {
    visit(block)
    if (block.children) walkBlocks(block.children, visit)
  }
}

export function countBlocks(blocks: readonly ImportBlock[]): number {
  let count = 0
  walkBlocks(blocks, () => count++)
  return count
}

/** Plain text of a whole document: block text and the readable props of leaf blocks. */
export function documentText(blocks: readonly ImportBlock[]): string {
  const lines: string[] = []
  walkBlocks(blocks, (block) => {
    const value = inlineText(block.content)
    if (value) lines.push(value)
    for (const key of ['caption', 'url', 'title', 'description', 'text'])
      if (typeof block.props?.[key] === 'string' && block.props[key]) lines.push(block.props[key] as string)
  })
  return lines.join('\n')
}
