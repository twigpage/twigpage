import type { MarkdownOptions } from './index.ts'
import { type InlineWriteOptions, writeInline } from './inline-out.ts'
import {
  inlineOf,
  LIST_TYPES,
  type MdBlock,
  normaliseNewlines,
  plainOf,
  prop,
  stringProp,
  type Table,
  tableOf,
} from './model.ts'
import { directiveAttributes, linkDestination, linkTitle, longestRun, prefixAttributes } from './syntax.ts'

const MULTI_LINE: InlineWriteOptions = {
  lineStart: true,
  attributes: true,
  singleLine: false,
  table: false,
  htmlCell: false,
  heading: false,
}
/** Content after something else on its line: titles, labels and cells. */
const SINGLE_LINE: InlineWriteOptions = { ...MULTI_LINE, lineStart: false, singleLine: true }
/** Content in square brackets. */
const LABEL: InlineWriteOptions = { ...SINGLE_LINE, attributes: false, label: true }

interface Context {
  options: MarkdownOptions
  multi: InlineWriteOptions
  single: InlineWriteOptions
  label: InlineWriteOptions
  /** Nesting level of the blocks being written; top-level blocks are level 1. */
  depth: number
}

/**
 * Blocks nested deeper are written one after another at this level. Without a limit, hostile block JSON overflowed
 * the stack at a few thousand levels, and the output grew with the square of the depth because every level indents
 * all lines below it. 40 keeps the Markdown readable: markdown-it stops at 100 levels of tokens, a list level takes
 * two of them and inline marks a few more, so deeper lists would lose their content when read back.
 */
export const MAX_WRITE_DEPTH = 40

export function createContext(options: MarkdownOptions = {}): Context {
  return {
    options,
    multi: { ...MULTI_LINE, names: options.names },
    single: { ...SINGLE_LINE, names: options.names },
    label: { ...LABEL, names: options.names },
    depth: 0,
  }
}

/** The blocks and everything below them as one flat list in document order, without recursion. */
function flatten(blocks: readonly MdBlock[]): MdBlock[] {
  const out: MdBlock[] = []
  const stack = [...blocks].reverse()
  while (stack.length) {
    const block = stack.pop()!
    out.push({ ...block, children: [] })
    const children = Array.isArray(block.children) ? block.children : []
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!)
  }
  return out
}

const BULLETISH = new Set(['bulletListItem', 'checkListItem'])

/** Lines of a sequence of sibling blocks. */
export function writeBlocks(siblings: readonly MdBlock[], outer: Context): string[] {
  const ctx: Context = { ...outer, depth: outer.depth + 1 }
  const blocks =
    ctx.depth >= MAX_WRITE_DEPTH && siblings.some((block) => block.children?.length) ? flatten(siblings) : siblings
  const out: string[] = []
  let previous: MdBlock | undefined
  let previousNumber = 0
  for (const block of blocks) {
    let number = 0
    let separator: 'blank' | 'none' | 'restart' = 'blank'
    if (block.type === 'numberedListItem') {
      const continues = previous?.type === 'numberedListItem'
      const expected = continues ? previousNumber + 1 : 1
      const start = typeof block.props['start'] === 'number' ? (block.props['start'] as number) : undefined
      number = start ?? expected
      if (continues) separator = number === expected ? 'none' : 'restart'
    } else if (BULLETISH.has(block.type) && previous && BULLETISH.has(previous.type)) separator = 'none'
    if (out.length) {
      if (separator === 'blank') out.push('')
      // An empty comment ends a list, so the next one can start with its own number.
      if (separator === 'restart' && !ctx.options.annotate) out.push('', '<!-- -->', '')
      if (separator === 'restart' && ctx.options.annotate) out.push('')
    }
    if (ctx.options.annotate) out.push(ctx.options.annotate(block as never))
    out.push(...writeBlock(block, number, ctx, true))
    previous = block
    previousNumber = number
  }
  return out
}

/** Lines of one block. With `withChildren` false the children are left out. */
export function writeBlock(block: MdBlock, number: number, ctx: Context, withChildren: boolean): string[] {
  const children = withChildren ? (block.children ?? []) : []
  switch (block.type) {
    case 'paragraph':
      return withIndent(textBlock(block, ctx, ['align', 'text', 'background'], '<br>'), children, ctx)
    case 'heading':
      return heading(block, children, ctx)
    case 'bulletListItem':
    case 'numberedListItem':
    case 'checkListItem':
      return listItem(block, number, children, ctx)
    case 'toggleListItem':
      return container(
        'toggle',
        toggleLabel(block, ctx),
        blockAttrs(block, ['align', 'text', 'background']),
        children,
        ctx,
      )
    case 'quote':
      return quote(block, children, ctx)
    case 'codeBlock': {
      const language = stringProp(block, 'language')
      return withIndent(fence(plainOf(block.content), language === 'text' ? '' : language), children, ctx)
    }
    case 'mermaid':
      return withIndent(fence(plainOf(block.content), 'mermaid'), children, ctx)
    case 'math':
      return withIndent(mathFence(plainOf(block.content)), children, ctx)
    case 'table':
      return withIndent(table(block, ctx), children, ctx)
    case 'image':
      return withIndent(image(block, ctx), children, ctx)
    case 'video':
    case 'audio':
    case 'file':
      return withIndent([media(block, ctx)], children, ctx)
    case 'divider':
      return withIndent(['---'], children, ctx)
    case 'callout':
      return callout(block, children, ctx)
    case 'columnList':
      return columns(block, ctx)
    case 'column':
      return container('column', undefined, directiveAttributes({ width: columnWidth(block) }), children, ctx)
    case 'databaseView': {
      const databaseId = stringProp(block, 'databaseId')
      const title = ctx.options.names?.database?.(databaseId)?.title
      const label = title === undefined ? '' : `[${writeInline(inlineOf(title), ctx.label)}]`
      return withIndent(
        [`::database${label}${directiveAttributes({ id: databaseId, view: stringProp(block, 'viewId') })}`],
        children,
        ctx,
      )
    }
    case 'bookmark':
      return withIndent(
        [
          `::bookmark${directiveAttributes({
            url: stringProp(block, 'url'),
            title: stringProp(block, 'title'),
            description: stringProp(block, 'description'),
          })}`,
        ],
        children,
        ctx,
      )
    case 'tableOfContents':
      return withIndent(['::toc'], children, ctx)
    case 'childPages':
      return withIndent(['::child-pages'], children, ctx)
    case 'unknown':
      return withIndent(
        [
          `::unknown${directiveAttributes({
            source: stringProp(block, 'source'),
            kind: stringProp(block, 'kind'),
            text: stringProp(block, 'text'),
            data: stringProp(block, 'data'),
          })}`,
        ],
        children,
        ctx,
      )
    default:
      // A type this version does not know: keep a visible trace and its children.
      return withIndent([`::unknown${directiveAttributes({ kind: block.type })}`], children, ctx)
  }
}

const ATTR_NAMES: Record<string, string> = { align: 'textAlignment', text: 'textColor', background: 'backgroundColor' }
const ATTR_DEFAULTS: Record<string, string> = {
  textAlignment: 'left',
  textColor: 'default',
  backgroundColor: 'default',
}

function blockAttrValues(block: MdBlock, keys: string[]): Record<string, string | undefined> {
  const values: Record<string, string | undefined> = {}
  for (const key of keys) {
    const name = ATTR_NAMES[key]!
    const value = stringProp(block, name)
    values[key] = value && value !== ATTR_DEFAULTS[name] ? value : undefined
  }
  return values
}

const blockAttrs = (block: MdBlock, keys: string[]): string => directiveAttributes(blockAttrValues(block, keys))

/** Inline content with the attribute prefix. `empty` is written when there is no content. */
function textContent(block: MdBlock, options: InlineWriteOptions, keys: string[], empty: string): string {
  const prefix = prefixAttributes(blockAttrValues(block, keys))
  // After a prefix nothing can start a block, a check box or another prefix any more.
  const place = prefix ? { ...options, lineStart: false, attributes: false, listItem: false } : options
  const text = writeInline(inlineOf(block.content), place) || empty
  return prefix && text ? `${prefix} ${text}` : prefix || text
}

const textBlock = (block: MdBlock, ctx: Context, keys: string[], empty: string, listItem = false): string[] =>
  textContent(block, listItem ? { ...ctx.multi, listItem } : ctx.multi, keys, empty).split('\n')

function heading(block: MdBlock, children: MdBlock[], ctx: Context): string[] {
  const level = Math.min(6, Math.max(1, Number(prop(block, 'level')) || 1))
  if (prop(block, 'isToggleable') === true) {
    const attrs = directiveAttributes({ level, ...blockAttrValues(block, ['align', 'text', 'background']) })
    return container('toggle', toggleLabel(block, ctx), attrs, children, ctx)
  }
  const text = textContent(block, { ...ctx.single, heading: true }, ['align', 'text', 'background'], '')
  return withIndent([`${'#'.repeat(level)}${text ? ` ${text}` : ''}`], children, ctx)
}

const toggleLabel = (block: MdBlock, ctx: Context): string => writeInline(inlineOf(block.content), ctx.label)

function listItem(block: MdBlock, number: number, children: MdBlock[], ctx: Context): string[] {
  const marker = block.type === 'numberedListItem' ? `${number}. ` : '- '
  const check = block.type === 'checkListItem' ? (prop(block, 'checked') === true ? '[x] ' : '[ ] ') : ''
  const lines = textBlock(block, ctx, ['align', 'text', 'background'], '<br>', !check)
  lines[0] = `${marker}${check}${lines[0]}`
  const pad = ' '.repeat(marker.length)
  if (children.length) {
    const first = children[0]!
    // A list right below needs no blank line; anything else would join the item's paragraph without one.
    // `<br>` alone is an HTML block, which runs on until a blank line.
    const breaksOnly = /^(<br>)+$/.test(writeInline(inlineOf(block.content), ctx.multi) || '<br>')
    const tight =
      !breaksOnly &&
      (BULLETISH.has(first.type) || (first.type === 'numberedListItem' && (first.props['start'] ?? 1) === 1))
    if (!tight || ctx.options.annotate) lines.push('')
    lines.push(...writeBlocks(children, ctx))
  }
  return lines.map((line, index) => (index === 0 || line === '' ? line : pad + line))
}

function quote(block: MdBlock, children: MdBlock[], ctx: Context): string[] {
  const hasContent = inlineOf(block.content).length > 0
  const lines =
    hasContent || children.length || prefixAttributes(blockAttrValues(block, ['text', 'background']))
      ? textBlock(block, ctx, ['text', 'background'], '<br>')
      : ['']
  if (children.length) lines.push('', ...writeBlocks(children, ctx))
  return lines.map((line) => (line === '' ? '>' : `> ${line}`))
}

function callout(block: MdBlock, children: MdBlock[], ctx: Context): string[] {
  const attrs = directiveAttributes({
    icon: stringProp(block, 'icon') === '💡' ? undefined : stringProp(block, 'icon'),
    text: stringProp(block, 'textColor') === 'default' ? undefined : stringProp(block, 'textColor'),
    background: stringProp(block, 'backgroundColor') === 'gray' ? undefined : stringProp(block, 'backgroundColor'),
  })
  const text = writeInline(inlineOf(block.content), ctx.multi)
  const inner = text ? text.split('\n') : children.length ? ['<br>'] : []
  if (children.length) inner.push('', ...writeBlocks(children, ctx))
  return containerLines('callout', undefined, attrs, inner)
}

const columnWidth = (block: MdBlock): number | undefined => {
  const width = Number(prop(block, 'width'))
  return Number.isFinite(width) && width !== 1 ? width : undefined
}

function columns(block: MdBlock, ctx: Context): string[] {
  const inner: string[] = []
  for (const column of block.children ?? []) {
    if (inner.length) inner.push('')
    if (ctx.options.annotate) inner.push(ctx.options.annotate(column as never))
    if (column.type === 'column')
      inner.push(
        ...container(
          'column',
          undefined,
          directiveAttributes({ width: columnWidth(column) }),
          column.children ?? [],
          ctx,
        ),
      )
    else inner.push(...container('column', undefined, '', [column], ctx))
  }
  return containerLines('columns', undefined, '', inner)
}

function container(name: string, label: string | undefined, attrs: string, children: MdBlock[], ctx: Context) {
  return containerLines(name, label, attrs, writeBlocks(children, ctx))
}

/** A container directive whose fence is longer than any colon run inside, so nothing inside can close it. */
function containerLines(name: string, label: string | undefined, attrs: string, inner: string[]): string[] {
  let longest = 2
  for (const line of inner) {
    const match = /^[\s>]*(:{3,})/.exec(line)
    if (match && match[1]!.length > longest) longest = match[1]!.length
  }
  const colons = ':'.repeat(longest + 1)
  return [`${colons}${name}${label === undefined ? '' : `[${label}]`}${attrs}`, ...inner, colons]
}

/** Children of a block that has no nesting of its own in Markdown. */
function withIndent(lines: string[], children: MdBlock[], ctx: Context): string[] {
  if (!children.length) return lines
  return [...lines, '', ...container('indent', undefined, '', children, ctx)]
}

function fence(source: string, info: string): string[] {
  const code = normaliseNewlines(source)
  const ticks = '`'.repeat(Math.max(3, longestRun(code, '`') + 1))
  const safeInfo = info.replace(/[`\s]/g, '')
  return [`${ticks}${safeInfo}`, ...(code === '' ? [] : code.split('\n')), ticks]
}

function mathFence(source: string): string[] {
  const code = normaliseNewlines(source)
  const dollars = '$'.repeat(Math.max(2, longestRun(code, '$') + 1))
  return [dollars, ...(code === '' ? [] : code.split('\n')), dollars]
}

function mediaAttrs(block: MdBlock, withName: boolean): Record<string, string | number | undefined> {
  const width = block.props['previewWidth']
  const attrs: Record<string, string | number | undefined> = {}
  if (withName) attrs['src'] = stringProp(block, 'url')
  if (withName) attrs['name'] = stringProp(block, 'name')
  if (typeof width === 'number' && Number.isFinite(width)) attrs['width'] = width
  if (block.type === 'image' || block.type === 'video') {
    const align = stringProp(block, 'textAlignment')
    if (align !== 'left') attrs['align'] = align
  }
  const background = stringProp(block, 'backgroundColor')
  if (background !== 'default') attrs['background'] = background
  return attrs
}

function image(block: MdBlock, ctx: Context): string[] {
  const caption = stringProp(block, 'caption')
  const name = stringProp(block, 'name')
  const url = stringProp(block, 'url')
  if (/[\n\r]/.test(caption + name + url)) return [media(block, ctx)]
  const title = name ? ` ${linkTitle(name)}` : ''
  const after = `](${linkDestination(url)}${title})${prefixAttributes(mediaAttrs(block, false))}`
  return [`![${writeInline(inlineOf(caption), { ...ctx.label, after })}${after}`]
}

function media(block: MdBlock, ctx: Context): string {
  const caption = stringProp(block, 'caption')
  const label = caption ? `[${writeInline(inlineOf(caption), ctx.label)}]` : ''
  return `::${block.type}${label}${directiveAttributes(mediaAttrs(block, true))}`
}

function cellAttrs(props: { textAlignment: string; textColor: string; backgroundColor: string }, align: boolean) {
  return {
    align: align && props.textAlignment !== 'left' ? props.textAlignment : undefined,
    text: props.textColor !== 'default' ? props.textColor : undefined,
    background: props.backgroundColor !== 'default' ? props.backgroundColor : undefined,
  }
}

function table(block: MdBlock, ctx: Context): string[] {
  const content = tableOf(block.content)
  const textColor = stringProp(block, 'textColor')
  const width = content.rows[0]?.cells.reduce((sum, cell) => sum + cell.props.colspan, 0) ?? 0
  const simple =
    content.rows.length > 0 &&
    width > 0 &&
    content.rows.every(
      (row) =>
        row.cells.length === width && row.cells.every((cell) => cell.props.colspan === 1 && cell.props.rowspan === 1),
    )
  return simple ? gfmTable(content, width, textColor, ctx) : htmlTable(content, textColor, ctx)
}

const widthsAttr = (widths: (number | undefined)[]): string | undefined =>
  widths.some((w) => typeof w === 'number')
    ? widths.map((w) => (typeof w === 'number' ? String(w) : '')).join(',')
    : undefined

function gfmTable(content: Table, width: number, textColor: string, ctx: Context): string[] {
  const columnAlign: string[] = []
  for (let c = 0; c < width; c++) {
    const aligns = new Set(content.rows.map((row) => row.cells[c]!.props.textAlignment))
    const only = aligns.size === 1 ? [...aligns][0]! : 'mixed'
    columnAlign.push(only === 'center' || only === 'right' || only === 'left' ? only : 'mixed')
  }
  const options: InlineWriteOptions = { ...ctx.single, table: true }
  const rows = content.rows.map(
    (row) =>
      `| ${row.cells
        .map((cell, c) => {
          const prefix = prefixAttributes(cellAttrs(cell.props, columnAlign[c] === 'mixed'))
          const text = writeInline(cell.content, prefix ? { ...options, attributes: false } : options)
          return prefix && text ? `${prefix} ${text}` : prefix || text
        })
        .join(' | ')} |`,
  )
  const delimiter = `| ${columnAlign
    .map((align) => (align === 'center' ? ':-:' : align === 'right' ? '--:' : '---'))
    .join(' | ')} |`
  const widths = content.columnWidths.length === width ? content.columnWidths : []
  const attrs = directiveAttributes({
    'header-rows': content.headerRows === 1 ? undefined : String(content.headerRows ?? 0),
    'header-cols': content.headerCols ? content.headerCols : undefined,
    widths: widthsAttr(widths),
    text: textColor !== 'default' ? textColor : undefined,
  })
  return [...(attrs ? [`::table${attrs}`] : []), rows[0]!, delimiter, ...rows.slice(1)]
}

const htmlAttr = (name: string, value: string | number | undefined): string =>
  value === undefined || value === ''
    ? ''
    : ` ${name}="${String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}"`

/** Tables with merged cells have no Markdown syntax; they are written as HTML with Markdown inside the cells. */
function htmlTable(content: Table, textColor: string, ctx: Context): string[] {
  // Each cell is read as Markdown of its own, so its content starts a line.
  const options: InlineWriteOptions = { ...ctx.single, lineStart: true, attributes: false, table: true, htmlCell: true }
  const headerRows = content.headerRows ?? 0
  const headerCols = content.headerCols ?? 0
  const lines = [
    `<table${htmlAttr('data-header-rows', headerRows)}${htmlAttr('data-header-cols', headerCols)}${htmlAttr(
      'data-widths',
      widthsAttr(content.columnWidths),
    )}${htmlAttr('data-text', textColor !== 'default' ? textColor : undefined)}>`,
  ]
  content.rows.forEach((row, r) => {
    let column = 0
    const cells = row.cells.map((cell) => {
      const tag = r < headerRows || column < headerCols ? 'th' : 'td'
      column += cell.props.colspan
      const attrs = cellAttrs(cell.props, true)
      return `<${tag}${htmlAttr('colspan', cell.props.colspan === 1 ? undefined : cell.props.colspan)}${htmlAttr(
        'rowspan',
        cell.props.rowspan === 1 ? undefined : cell.props.rowspan,
      )}${htmlAttr('data-align', attrs.align)}${htmlAttr('data-text', attrs.text)}${htmlAttr(
        'data-background',
        attrs.background,
      )}>${writeInline(cell.content, options)}</${tag}>`
    })
    lines.push(`<tr>${cells.join('')}</tr>`)
  })
  lines.push('</table>')
  return lines
}

export const isListType = (type: string): boolean => LIST_TYPES.has(type)
