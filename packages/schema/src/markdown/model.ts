/**
 * Loose view of the block JSON. The converter works on plain objects and never needs the editor, so it runs in the
 * browser, in Node and in worker threads. The generated schema types are too wide to switch over comfortably; the
 * public functions cast at the boundary.
 */

export type Styles = Record<string, boolean | string>
export interface TextItem {
  type: 'text'
  text: string
  styles: Styles
}
export interface LinkItem {
  type: 'link'
  href: string
  content: TextItem[]
}
export type NodeType = 'pageMention' | 'userMention' | 'dateMention' | 'inlineMath'
export interface NodeItem {
  type: NodeType
  props: Record<string, string>
}
export type InlineItem = TextItem | LinkItem | NodeItem

export interface CellProps {
  backgroundColor: string
  textColor: string
  textAlignment: string
  colspan: number
  rowspan: number
}
export interface Cell {
  type: 'tableCell'
  props: CellProps
  content: InlineItem[]
}
export interface Table {
  type: 'tableContent'
  columnWidths: (number | undefined)[]
  headerRows?: number
  headerCols?: number
  rows: { cells: Cell[] }[]
}

export interface MdBlock {
  id?: string
  type: string
  props: Record<string, unknown>
  content?: unknown
  children: MdBlock[]
}

const colours = { backgroundColor: 'default', textColor: 'default' }
const text = { ...colours, textAlignment: 'left' }
const media = { backgroundColor: 'default', name: '', url: '', caption: '' }

/** Defaults of every prop, the same as in the editor schema (a test keeps them equal). */
export const BLOCK_DEFAULTS: Record<string, Record<string, unknown>> = {
  paragraph: text,
  heading: { ...text, level: 1, isToggleable: false },
  bulletListItem: text,
  numberedListItem: text,
  checkListItem: { ...text, checked: false },
  toggleListItem: text,
  quote: colours,
  codeBlock: { language: 'text' },
  table: { textColor: 'default' },
  image: { textAlignment: 'left', ...media },
  video: { textAlignment: 'left', ...media },
  audio: media,
  file: media,
  divider: {},
  callout: { backgroundColor: 'gray', textColor: 'default', icon: '💡' },
  mermaid: {},
  math: {},
  columnList: {},
  column: { width: 1 },
  databaseView: { databaseId: '', viewId: '' },
  bookmark: { url: '', title: '', description: '' },
  tableOfContents: {},
  childPages: {},
  unknown: { source: '', kind: '', text: '', data: '' },
}

export const LIST_TYPES = new Set(['bulletListItem', 'numberedListItem', 'checkListItem'])

export function makeBlock(
  type: string,
  props: Record<string, unknown> = {},
  content?: unknown,
  children: MdBlock[] = [],
): MdBlock {
  const merged: Record<string, unknown> = { ...BLOCK_DEFAULTS[type] }
  for (const [key, value] of Object.entries(props)) if (value !== undefined) merged[key] = value
  const block: MdBlock = { type, props: merged, children }
  if (content !== undefined) block.content = content
  return block
}

/** Defaults of a block type; own keys only, so a block typed `constructor` finds nothing. */
const defaultsOf = (type: string): Record<string, unknown> | undefined =>
  Object.hasOwn(BLOCK_DEFAULTS, type) ? BLOCK_DEFAULTS[type] : undefined

export const prop = (block: MdBlock, key: string): unknown => {
  const props = block.props
  if (props && Object.hasOwn(props, key) && props[key] !== undefined && props[key] !== null) return props[key]
  const defaults = defaultsOf(block.type)
  return defaults && Object.hasOwn(defaults, key) ? defaults[key] : undefined
}

export const stringProp = (block: MdBlock, key: string): string => {
  const value = prop(block, key)
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

/** Inline content in any accepted form (partial blocks may use plain strings). */
export function inlineOf(content: unknown): InlineItem[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content, styles: {} }] : []
  if (!Array.isArray(content)) return []
  const items: InlineItem[] = []
  for (const raw of content as unknown[]) {
    if (typeof raw === 'string') {
      items.push({ type: 'text', text: raw, styles: {} })
      continue
    }
    if (!raw || typeof raw !== 'object') continue
    const item = raw as { type?: string; text?: unknown; styles?: unknown; href?: unknown; content?: unknown }
    if (item.type === 'text')
      items.push({ type: 'text', text: String(item.text ?? ''), styles: (item.styles ?? {}) as Styles })
    else if (item.type === 'link')
      items.push({
        type: 'link',
        href: String(item.href ?? ''),
        content: inlineOf(item.content).filter((c): c is TextItem => c.type === 'text'),
      })
    else if (
      item.type === 'pageMention' ||
      item.type === 'userMention' ||
      item.type === 'dateMention' ||
      item.type === 'inlineMath'
    )
      items.push({ type: item.type, props: { ...((raw as { props?: Record<string, string> }).props ?? {}) } })
  }
  return items
}

/** Text of a `plain` content block such as code. */
export function plainOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return (content as unknown[])
    .map((item) =>
      typeof item === 'string'
        ? item
        : item && typeof item === 'object'
          ? String((item as { text?: unknown }).text ?? '')
          : '',
    )
    .join('')
}

export const plainContent = (source: string): TextItem[] => (source ? [{ type: 'text', text: source, styles: {} }] : [])

const cellProps = (props: Partial<CellProps> | undefined): CellProps => ({
  backgroundColor: props?.backgroundColor ?? 'default',
  textColor: props?.textColor ?? 'default',
  textAlignment: props?.textAlignment ?? 'left',
  colspan: props?.colspan ?? 1,
  rowspan: props?.rowspan ?? 1,
})

/** Table content with every cell in the full `tableCell` form. */
export function tableOf(content: unknown): Table {
  const raw = (content && typeof content === 'object' ? content : {}) as Partial<Table> & { rows?: unknown }
  const rows = Array.isArray(raw.rows) ? (raw.rows as { cells?: unknown }[]) : []
  const table: Table = {
    type: 'tableContent',
    columnWidths: Array.isArray(raw.columnWidths) ? [...raw.columnWidths] : [],
    rows: rows.map((row) => ({
      cells: (Array.isArray(row?.cells) ? (row.cells as unknown[]) : []).map((cell): Cell => {
        if (cell && typeof cell === 'object' && (cell as { type?: string }).type === 'tableCell') {
          const full = cell as { props?: Partial<CellProps>; content?: unknown }
          return { type: 'tableCell', props: cellProps(full.props), content: inlineOf(full.content) }
        }
        return { type: 'tableCell', props: cellProps(undefined), content: inlineOf(cell) }
      }),
    })),
  }
  if (raw.headerRows) table.headerRows = raw.headerRows
  if (raw.headerCols) table.headerCols = raw.headerCols
  return table
}

/** CR and CRLF would end lines inside Markdown; documents store plain LF. */
export const normaliseNewlines = (value: string): string => value.replace(/\r\n?/g, '\n')
