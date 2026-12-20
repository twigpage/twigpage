import type {
  Blockquote,
  Html,
  List,
  Table as MdTable,
  Node,
  Paragraph,
  PhrasingContent,
  Root,
  RootContent,
} from 'mdast'
import { isSafeUrl, type UrlUse } from '../api/safety.ts'
import { normaliseLanguage } from '../editor/constants.ts'
import type { ContainerDirective, LeafDirective } from './ast.ts'
import { groupDetails } from './details.ts'
import {
  checkAttributes,
  normaliseLabel,
  plainText,
  type ReadContext,
  readInline,
  shorten,
  sourceOf,
  takePrefix,
} from './inline-in.ts'
import {
  type Cell,
  type CellProps,
  type InlineItem,
  type MdBlock,
  makeBlock,
  plainContent,
  type Table,
} from './model.ts'
import { parseInline, parseMarkdown, tableBudget } from './parse.ts'

const TEXT_KEYS = new Set(['align', 'text', 'background'])
const QUOTE_KEYS = new Set(['text', 'background'])
const ALIGNMENTS = new Set(['left', 'center', 'right', 'justify'])
/** Nesting deeper than this is flattened; it protects the stack against hostile input. */
const MAX_DEPTH = 64
/** Enough to learn from; a document with thousands of mistakes needs no list of them all. */
const MAX_WARNINGS = 20
/** `[//]: # (text)` and the like are the known way to write a comment in Markdown. */
const COMMENT_LABELS = new Set(['//', 'comment', '#', '_'])

const ALERTS: Record<string, { icon: string; color: string }> = {
  note: { icon: 'ℹ️', color: 'blue' },
  info: { icon: 'ℹ️', color: 'blue' },
  tip: { icon: '💡', color: 'green' },
  success: { icon: '✅', color: 'green' },
  important: { icon: '❗', color: 'purple' },
  warning: { icon: '⚠️', color: 'yellow' },
  caution: { icon: '🛑', color: 'red' },
  danger: { icon: '🛑', color: 'red' },
  error: { icon: '🛑', color: 'red' },
}

/** Own keys only: a directive named `constructor` must not find Object's constructor. */
const alertOf = (name: string) => (Object.hasOwn(ALERTS, name.toLowerCase()) ? ALERTS[name.toLowerCase()] : undefined)

/** Addresses a browser could run (`javascript:` and the like) are dropped; the block stays, without the address. */
const safeUrl = (url: string, use: UrlUse): string => (isSafeUrl(url, use) ? url : '')
const urlUse = (type: string): UrlUse => (type === 'image' ? 'image' : 'media')

export function readDocument(markdown: string, onWarning?: (message: string) => void): MdBlock[] {
  const budget = tableBudget()
  const warnings = new Set<string>()
  const warn = (message: string) => {
    if (warnings.size >= MAX_WARNINGS || warnings.has(message)) return
    warnings.add(message)
    onWarning?.(message)
  }
  const tree = parseMarkdown(markdown, { tableBudget: budget }, (label) => {
    if (!COMMENT_LABELS.has(label.toLowerCase()))
      warn(`[${shorten(label)}]: is the address for a link, but no link uses it, so it was left out.`)
  })
  const ctx: ReadContext = { source: markdown, definitions: new Map(), depth: 0, tableBudget: budget, warn }
  collectDefinitions(tree, ctx)
  return readFlow(tree.children, ctx)
}

function collectDefinitions(node: Node, ctx: ReadContext) {
  if (node.type === 'definition') {
    const definition = node as RootContent & { type: 'definition' }
    const key = normaliseLabel(definition.identifier)
    if (!ctx.definitions.has(key)) ctx.definitions.set(key, definition)
  }
  const children = (node as { children?: Node[] }).children
  if (children) for (const child of children) collectDefinitions(child, ctx)
}

function textProps(
  attrs: Record<string, string>,
  keys: ReadonlySet<string>,
  ctx: ReadContext,
): Record<string, unknown> {
  const props: Record<string, unknown> = {}
  const align = keys.has('align') ? alignment(attrs['align'], ctx) : undefined
  if (align) props['textAlignment'] = align
  if (attrs['text']) props['textColor'] = attrs['text']
  if (attrs['background']) props['backgroundColor'] = attrs['background']
  return props
}

function alignment(value: string | null | undefined, ctx: ReadContext): string | undefined {
  if (!value || ALIGNMENTS.has(value)) return value || undefined
  ctx.warn(`align="${shorten(value)}" is not known and was left out; use left, center, right or justify.`)
  return undefined
}

/** Reads sibling blocks. Keeps track of list numbering so that numbers continue across our separators. */
class Flow {
  readonly out: MdBlock[] = []
  private lastNumber = 0
  pendingTable: Record<string, string> | undefined

  push(block: MdBlock, number = 0) {
    this.out.push(block)
    this.lastNumber = number
  }

  pushAll(blocks: MdBlock[]) {
    for (const block of blocks) this.push(block)
  }

  /** Number the next numbered item would show if it continued the list above. */
  expectedNumber(): number {
    return this.lastNumber + 1
  }
}

export function readFlow(nodes: readonly RootContent[], ctx: ReadContext): MdBlock[] {
  const flow = new Flow()
  const inner: ReadContext = { ...ctx, depth: ctx.depth + 1 }
  for (const node of groupDetails(nodes, ctx.tableBudget)) {
    const pending = flow.pendingTable
    flow.pendingTable = undefined
    if (inner.depth > MAX_DEPTH) {
      const text = sourceOf(node, ctx).trim()
      if (text) flow.push(makeBlock('paragraph', {}, plainContent(text)))
      continue
    }
    readNode(node, flow, inner, pending)
  }
  return flow.out
}

function readNode(node: RootContent, flow: Flow, ctx: ReadContext, pendingTable: Record<string, string> | undefined) {
  switch (node.type) {
    case 'paragraph':
      return paragraph(node, flow, ctx)
    case 'heading': {
      const { attrs, nodes } = takePrefix(node.children, TEXT_KEYS, ctx)
      return flow.push(
        makeBlock('heading', { ...textProps(attrs, TEXT_KEYS, ctx), level: node.depth }, readInline(nodes, ctx)),
      )
    }
    case 'thematicBreak':
      return flow.push(makeBlock('divider'))
    case 'blockquote':
      return blockquote(node, flow, ctx)
    case 'list':
      return list(node, flow, ctx)
    case 'code': {
      const lang = (node.lang ?? '').toLowerCase()
      if (lang === 'mermaid') return flow.push(makeBlock('mermaid', {}, plainContent(node.value)))
      if (lang === 'math') return flow.push(makeBlock('math', {}, plainContent(node.value)))
      return flow.push(makeBlock('codeBlock', { language: normaliseLanguage(lang) }, plainContent(node.value)))
    }
    case 'math':
      return flow.push(makeBlock('math', {}, plainContent(node.value)))
    case 'table':
      return flow.push(gfmTable(node, ctx, pendingTable))
    case 'html':
      return html(node, flow, ctx)
    case 'containerDirective':
      return containerDirective(node, flow, ctx)
    case 'leafDirective':
      return leafDirective(node, flow, ctx)
    case 'footnoteDefinition': {
      const blocks = readFlow(node.children, ctx)
      const label: InlineItem = { type: 'text', text: `[${node.label ?? node.identifier}] `, styles: {} }
      const first = blocks[0]
      if (first?.type === 'paragraph') first.content = [label, ...((first.content as InlineItem[]) ?? [])]
      else blocks.unshift(makeBlock('paragraph', {}, [label]))
      return flow.pushAll(blocks)
    }
    case 'definition':
    case 'yaml':
      return
    default: {
      const text = sourceOf(node, ctx).trim()
      if (text) flow.push(makeBlock('paragraph', {}, plainContent(text)))
    }
  }
}

const isWhitespaceText = (node: PhrasingContent): boolean => node.type === 'text' && node.value.trim() === ''

function paragraph(node: Paragraph, flow: Flow, ctx: ReadContext) {
  const children = node.children
  const images = children.filter((child) => child.type === 'image')
  if (images.length) {
    // An image alone on its line (with our attributes after it) is an image block.
    const rest = children.filter((child) => child.type !== 'image')
    const attrsText = rest.length === 1 && rest[0]!.type === 'text' ? rest[0]!.value : ''
    const trailing = /^\{([^}]*)\}$/.test(attrsText) ? parseLooseAttrs(attrsText.slice(1, -1)) : undefined
    const onlyImages = rest.every(isWhitespaceText) || (images.length === 1 && trailing !== undefined)
    const imageBlocks = images.map((image) =>
      makeBlock('image', {
        url: safeUrl(image.url, 'image'),
        caption: image.alt ?? '',
        name: image.title ?? '',
        ...(onlyImages && trailing ? mediaProps(trailing, 'image', 'Image', ctx) : {}),
      }),
    )
    if (onlyImages) return flow.pushAll(imageBlocks)
    readTextParagraph(rest, flow, ctx)
    return flow.pushAll(imageBlocks)
  }
  readTextParagraph(children, flow, ctx)
}

function readTextParagraph(children: PhrasingContent[], flow: Flow, ctx: ReadContext) {
  const { attrs, nodes } = takePrefix(children, TEXT_KEYS, ctx)
  flow.push(makeBlock('paragraph', textProps(attrs, TEXT_KEYS, ctx), readInline(nodes, ctx)))
}

/** The lookbehind starts keys only at the start of a word; without it a long word was rescanned from every letter. */
function parseLooseAttrs(text: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const part of text.matchAll(/(?<![A-Za-z-])([A-Za-z-]+)=(?:"([^"]*)"|([^\s"}]+))/g))
    attrs[part[1]!] = part[2] ?? part[3] ?? ''
  return attrs
}

function mediaProps(
  attrs: Record<string, string | null | undefined>,
  type: string,
  where: string,
  ctx: ReadContext,
): Record<string, unknown> {
  const props: Record<string, unknown> = {}
  const visual = type === 'image' || type === 'video'
  checkAttributes(where, attrs, ['src', 'name', 'background', ...(visual ? ['width', 'align'] : [])], ctx)
  if (attrs['src'] != null) props['url'] = safeUrl(attrs['src'], urlUse(type))
  if (attrs['name'] != null) props['name'] = attrs['name']
  const width = Number(attrs['width'])
  if (attrs['width'] && visual) {
    if (Number.isFinite(width)) props['previewWidth'] = width
    else ctx.warn(`${where}: width="${shorten(attrs['width'])}" was left out; it is a number of pixels.`)
  }
  const align = visual ? alignment(attrs['align'], ctx) : undefined
  if (align) props['textAlignment'] = align
  if (attrs['background']) props['backgroundColor'] = attrs['background']
  return props
}

/** Splits a container's children into its own inline content and its child blocks. */
function contentAndChildren(
  nodes: readonly RootContent[],
  ctx: ReadContext,
  keys: ReadonlySet<string>,
): { content: InlineItem[]; props: Record<string, unknown>; children: MdBlock[] } {
  const first = nodes[0]
  if (first?.type === 'paragraph' && !first.children.some((child) => child.type === 'image')) {
    const { attrs, nodes: inline } = takePrefix(first.children, keys, ctx)
    return {
      content: readInline(inline, ctx),
      props: textProps(attrs, keys, ctx),
      children: readFlow(nodes.slice(1), ctx),
    }
  }
  if (first?.type === 'html' && isBreaksOnly(first.value))
    return { content: breaksContent(first.value), props: {}, children: readFlow(nodes.slice(1), ctx) }
  return { content: [], props: {}, children: readFlow(nodes, ctx) }
}

function blockquote(node: Blockquote, flow: Flow, ctx: ReadContext) {
  const first = node.children[0]
  if (first?.type === 'paragraph' && first.children[0]?.type === 'text') {
    // An escaped `\[!note]` is text.
    const written = (first.data as { raw?: string } | undefined)?.raw?.startsWith('[!') !== false
    const match = written && /^\[!(note|tip|important|warning|caution)\][ \t]*(\n|$)/i.exec(first.children[0].value)
    if (match) {
      const alert = alertOf(match[1]!)!
      const head = first.children[0]
      const rest: PhrasingContent[] = [
        { ...head, value: head.value.slice(match[0].length) },
        ...first.children.slice(1),
      ]
      const paragraphNode: Paragraph = { type: 'paragraph', children: rest.filter((n) => n.type !== 'text' || n.value) }
      const { content, children } = contentAndChildren(
        [...(paragraphNode.children.length ? [paragraphNode] : []), ...node.children.slice(1)],
        ctx,
        QUOTE_KEYS,
      )
      return flow.push(makeBlock('callout', { icon: alert.icon, backgroundColor: alert.color }, content, children))
    }
  }
  const { content, props, children } = contentAndChildren(node.children, ctx, QUOTE_KEYS)
  flow.push(makeBlock('quote', props, content, children))
}

function list(node: List, flow: Flow, ctx: ReadContext) {
  let number = node.start ?? 1
  node.children.forEach((item, index) => {
    const { content, props, children } = contentAndChildren(item.children, ctx, TEXT_KEYS)
    if (typeof item.checked === 'boolean') {
      flow.push(makeBlock('checkListItem', { ...props, checked: item.checked }, content, children))
      return
    }
    if (!node.ordered) {
      flow.push(makeBlock('bulletListItem', props, content, children))
      return
    }
    // Only a number that differs from the continued count is stored, so separate Markdown lists can continue.
    const start = index === 0 && number !== flow.expectedNumber() ? number : undefined
    flow.push(makeBlock('numberedListItem', { ...props, start }, content, children), number)
    number++
  })
}

const BREAKS_ONLY = /^(?:\s*<br\s*\/?>)+\s*$/i
const isBreaksOnly = (value: string): boolean => BREAKS_ONLY.test(value)
const breaksContent = (value: string): InlineItem[] => {
  const count = value.match(/<br/gi)?.length ?? 1
  return count > 1 ? [{ type: 'text', text: '\n'.repeat(count - 1), styles: {} }] : []
}

function html(node: Html, flow: Flow, ctx: ReadContext) {
  const value = node.value
  const withoutComments = value.replace(/<!--[\s\S]*?(-->|$)/g, '').trim()
  if (!withoutComments) return
  if (isBreaksOnly(withoutComments)) return flow.push(makeBlock('paragraph', {}, breaksContent(withoutComments)))
  const tableStart = value.replace(/^(\s*<!--[\s\S]*?-->)*\s*/, '')
  if (/^<table[\s>]/i.test(tableStart)) {
    const end = /^[\s\S]*<\/table\s*>/i.exec(tableStart)?.[0].length ?? tableStart.length
    const table = htmlTable(tableStart.slice(0, end), ctx)
    if (table) {
      flow.push(table)
      // Without a blank line after the table, the text below it belongs to the same block of HTML.
      const after = tableStart.slice(end).trim()
      if (after) flow.pushAll(readFlow(parseMarkdown(after, { tableBudget: ctx.tableBudget }).children, ctx))
      return
    }
  }
  // Other raw HTML: keep what a reader would see, as plain text.
  const text = decodeEntities(stripTags(withoutComments))
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim()
  if (text) flow.push(makeBlock('paragraph', {}, plainContent(text.replace(/\n+/g, ' '))))
  else {
    const lost = /<(?:img|video|audio|iframe|embed|object|svg|input)\b[^<>]*>/i.exec(withoutComments)
    if (lost) ctx.warn(`The HTML ${shorten(lost[0])} was left out; use ![caption](address) for images.`)
  }
}

/**
 * Replaces every `<…>` by a space, like `/<[^>]*>/g` but in one pass: the expression rescanned the rest of the text
 * from every `<` that has no `>` after it (quadratic).
 */
function stripTags(text: string): string {
  let out = ''
  let pos = 0
  for (;;) {
    const open = text.indexOf('<', pos)
    const close = open < 0 ? -1 : text.indexOf('>', open + 1)
    if (close < 0) return out + text.slice(pos)
    out += `${text.slice(pos, open)} `
    pos = close + 1
  }
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X'))
      return safeCodePoint(Number.parseInt(entity.slice(2), 16), whole)
    if (entity.startsWith('#')) return safeCodePoint(Number.parseInt(entity.slice(1), 10), whole)
    const name = entity.toLowerCase()
    return Object.hasOwn(named, name) ? named[name]! : whole
  })
}

const safeCodePoint = (code: number, fallback: string): string =>
  Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fallback

function containerDirective(node: ContainerDirective, flow: Flow, ctx: ReadContext) {
  const attrs = node.attributes ?? {}
  const labelNode = node.children[0]
  const hasLabel = labelNode?.type === 'paragraph' && labelNode.data?.directiveLabel === true
  const label = hasLabel ? (labelNode as Paragraph).children : undefined
  const body = (hasLabel ? node.children.slice(1) : node.children) as RootContent[]
  const name = node.name.toLowerCase()
  const where = `:::${node.name}`
  const alert = alertOf(name)
  if (name === 'callout' || alert) {
    checkAttributes(where, attrs, ['icon', 'background', 'color', 'text', ...TITLE_KEYS], ctx)
    const title = titleOf(label, attrs, where, ctx)
    const { content, children } = title
      ? { content: readInline([strong(title)], ctx), children: readFlow(body, ctx) }
      : contentAndChildren(body, ctx, QUOTE_KEYS)
    const props: Record<string, unknown> = {
      icon: attrs['icon'] || alert?.icon,
      backgroundColor: attrs['background'] || attrs['color'] || alert?.color,
      textColor: attrs['text'] || undefined,
    }
    return flow.push(makeBlock('callout', props, content, children))
  }
  if (name === 'toggle' || name === 'details') {
    checkAttributes(where, attrs, [...TEXT_KEYS, 'level', ...TITLE_KEYS], ctx)
    const props = textProps(attrs as Record<string, string>, TEXT_KEYS, ctx)
    const content = readInline(titleOf(label, attrs, where, ctx) ?? [], ctx)
    const level = Number(attrs['level'])
    if (level >= 1 && level <= 6)
      return flow.push(makeBlock('heading', { ...props, level, isToggleable: true }, content, readFlow(body, ctx)))
    if (attrs['level'])
      ctx.warn(`${where}: level="${shorten(attrs['level'])}" was left out; it is a number from 1 to 6.`)
    return flow.push(makeBlock('toggleListItem', props, content, readFlow(body, ctx)))
  }
  if (name === 'columns') {
    checkAttributes(where, attrs, [], ctx)
    return columns(body, flow, ctx)
  }
  if (name === 'indent') {
    checkAttributes(where, attrs, [], ctx)
    const children = readFlow(body, ctx)
    const previous = flow.out.at(-1)
    if (previous) previous.children.push(...children)
    else flow.pushAll(children)
    return
  }
  // `:::column` outside columns, or a container we do not know: keep the content.
  ctx.warn(`${where} is not known here; its content was kept without it.`)
  const title = titleOf(label, attrs, where, ctx)
  if (title?.length) flow.push(makeBlock('paragraph', {}, readInline(title, ctx)))
  flow.pushAll(readFlow(body, ctx))
}

const strong = (children: PhrasingContent[]): PhrasingContent => ({ type: 'strong', children })

const TITLE_KEYS = ['title', 'label']

/** The title in square brackets, or else the `title` or `label` attribute, which reads the same way. */
function titleOf(
  label: PhrasingContent[] | undefined,
  attrs: Record<string, string | null | undefined>,
  where: string,
  ctx: ReadContext,
): PhrasingContent[] | undefined {
  const written = TITLE_KEYS.filter((key) => attrs[key])
  const used = label?.length ? undefined : written.shift()
  for (const key of written)
    ctx.warn(`${where}: ${key}="${shorten(attrs[key]!)}" was left out, because there is another title.`)
  return used ? parseInline(attrs[used]!) : label
}

function columns(body: RootContent[], flow: Flow, ctx: ReadContext) {
  const columnBlocks: MdBlock[] = []
  for (const child of body) {
    if (child.type === 'containerDirective' && child.name === 'column') {
      const width = Number(child.attributes?.['width'])
      checkAttributes(':::column', child.attributes, ['width'], ctx)
      columnBlocks.push(
        makeBlock(
          'column',
          Number.isFinite(width) && width > 0 ? { width } : {},
          undefined,
          readFlow(child.children, ctx),
        ),
      )
    } else {
      const blocks = readFlow([child], ctx)
      if (blocks.length) columnBlocks.push(makeBlock('column', {}, undefined, blocks))
    }
  }
  // The editor dissolves a column list with fewer than two columns into its content.
  if (columnBlocks.length < 2) return flow.pushAll(columnBlocks.flatMap((column) => column.children))
  flow.push(makeBlock('columnList', {}, undefined, columnBlocks))
}

function leafDirective(node: LeafDirective, flow: Flow, ctx: ReadContext) {
  const attrs = (node.attributes ?? {}) as Record<string, string | null | undefined>
  const get = (key: string): string => attrs[key] ?? ''
  const where = `::${node.name}`
  const check = (...known: string[]) => checkAttributes(where, attrs, known, ctx)
  switch (node.name.toLowerCase()) {
    case 'toc':
      check()
      return flow.push(makeBlock('tableOfContents'))
    case 'child-pages':
      check()
      return flow.push(makeBlock('childPages'))
    case 'database':
      check('id', 'view')
      return flow.push(makeBlock('databaseView', { databaseId: get('id'), viewId: get('view') }))
    case 'bookmark':
      check('url', 'title', 'description')
      return flow.push(
        makeBlock('bookmark', {
          url: safeUrl(get('url'), 'link'),
          title: get('title'),
          description: get('description'),
        }),
      )
    case 'unknown':
      check('source', 'kind', 'text', 'data')
      return flow.push(
        makeBlock('unknown', { source: get('source'), kind: get('kind'), text: get('text'), data: get('data') }),
      )
    case 'image':
    case 'video':
    case 'audio':
    case 'file': {
      const type = node.name.toLowerCase()
      return flow.push(
        makeBlock(type, { ...mediaProps(attrs, type, where, ctx), caption: plainText(node.children, ctx) }),
      )
    }
    case 'table':
      check('header-rows', 'header-cols', 'widths', 'text')
      flow.pendingTable = Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, v ?? '']))
      return
    default: {
      const text = sourceOf(node, ctx)
      if (text) flow.push(makeBlock('paragraph', {}, plainContent(text)))
    }
  }
}

const cellProps = (props: Partial<CellProps>): CellProps => ({
  backgroundColor: props.backgroundColor ?? 'default',
  textColor: props.textColor ?? 'default',
  textAlignment: props.textAlignment ?? 'left',
  colspan: props.colspan ?? 1,
  rowspan: props.rowspan ?? 1,
})

const parseWidths = (value: string | undefined, count: number): (number | undefined)[] => {
  const parts = value ? value.split(',') : []
  return Array.from({ length: count }, (_, i) => {
    const part = parts[i]
    const number = part ? Number(part) : Number.NaN
    return Number.isFinite(number) ? number : undefined
  })
}

function tableBlock(content: Table, textColor: string | undefined): MdBlock {
  return makeBlock('table', textColor ? { textColor } : {}, content)
}

function gfmTable(node: MdTable, ctx: ReadContext, attrs: Record<string, string> | undefined): MdBlock {
  const width = Math.max(0, ...node.children.map((row) => row.children.length))
  const rows = node.children.map((row) => ({
    cells: Array.from({ length: width }, (_, c): Cell => {
      const cell = row.children[c]
      const { attrs: cellAttrs, nodes } = cell
        ? takePrefix(cell.children, TEXT_KEYS, ctx)
        : { attrs: {} as Record<string, string>, nodes: [] }
      const align = alignment(cellAttrs['align'], ctx) ?? node.align?.[c]
      return {
        type: 'tableCell',
        props: cellProps({
          textAlignment: align ?? 'left',
          ...(cellAttrs['text'] ? { textColor: cellAttrs['text'] } : {}),
          ...(cellAttrs['background'] ? { backgroundColor: cellAttrs['background'] } : {}),
        }),
        content: readInline(nodes, ctx),
      }
    }),
  }))
  const headerRows = attrs?.['header-rows'] !== undefined ? Number(attrs['header-rows']) || 0 : 1
  const headerCols = Number(attrs?.['header-cols']) || 0
  const content: Table = { type: 'tableContent', columnWidths: parseWidths(attrs?.['widths'], width), rows }
  if (headerRows > 0) content.headerRows = headerRows
  if (headerCols > 0) content.headerCols = headerCols
  return tableBlock(content, attrs?.['text'])
}

const TABLE_TAG = /<(\/?)(table|thead|tbody|tfoot|tr|th|td)\b([^>]*)>/gi

const TAG_ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y

/**
 * Attributes of an HTML start tag, read from left to right as a browser does. One pass: a search for `name=`
 * anywhere rescanned a long attribute name from each of its characters (quadratic).
 */
function tagAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  let pos = 0
  while (pos < raw.length) {
    if (/\s/.test(raw.charAt(pos))) {
      pos++
      continue
    }
    TAG_ATTR.lastIndex = pos
    const match = TAG_ATTR.exec(raw)
    if (!match || TAG_ATTR.lastIndex === pos) {
      pos++
      continue
    }
    pos = TAG_ATTR.lastIndex
    const value = match[2] ?? match[3] ?? match[4]
    if (value !== undefined) attrs[match[1]!.toLowerCase()] = decodeEntities(value)
  }
  return attrs
}

/** Reads an HTML table: ours (merged cells, Markdown inside the cells) or a simple one written by hand. */
function htmlTable(value: string, ctx: ReadContext): MdBlock | undefined {
  let tableAttrs: Record<string, string> = {}
  const rows: { cells: Cell[]; header: boolean[] }[] = []
  let cell: { start: number; attrs: Record<string, string>; header: boolean } | undefined
  let overBudget = false
  const closeCell = (end: number) => {
    if (!cell || overBudget) return
    // Each cell is parsed on its own; beyond the document's cell budget the table is kept as text.
    ctx.tableBudget.cells--
    if (ctx.tableBudget.cells < 0) {
      overBudget = true
      return
    }
    if (!rows.length) rows.push({ cells: [], header: [] })
    const row = rows.at(-1)!
    row.cells.push(htmlCell(value.slice(cell.start, end), cell.attrs, ctx))
    row.header.push(cell.header)
    cell = undefined
  }
  // Only up to the last `>`: from a tag start without any `>` after it, the expression would scan to the end each time.
  for (const match of value.slice(0, value.lastIndexOf('>') + 1).matchAll(TABLE_TAG)) {
    const closing = match[1] === '/'
    const tag = match[2]!.toLowerCase()
    const index = match.index ?? 0
    if (tag === 'table' && !closing) tableAttrs = tagAttrs(match[3] ?? '')
    if (tag === 'td' || tag === 'th') {
      closeCell(index)
      if (!closing) cell = { start: index + match[0].length, attrs: tagAttrs(match[3] ?? ''), header: tag === 'th' }
    }
    if (tag === 'tr') {
      closeCell(index)
      if (!closing) rows.push({ cells: [], header: [] })
    }
    if (tag === 'table' && closing) closeCell(index)
  }
  closeCell(value.length)
  if (overBudget) return undefined
  const filled = rows
  const width = Math.max(0, ...filled.map((row) => row.cells.reduce((sum, c) => sum + c.props.colspan, 0)))
  let headerRows = 0
  while (headerRows < filled.length && filled[headerRows]!.header.every(Boolean)) headerRows++
  const explicitRows = tableAttrs['data-header-rows']
  const explicitCols = tableAttrs['data-header-cols']
  const content: Table = {
    type: 'tableContent',
    columnWidths: parseWidths(tableAttrs['data-widths'], width),
    rows: filled.map((row) => ({ cells: row.cells })),
  }
  const rowsCount = explicitRows !== undefined ? Number(explicitRows) || 0 : headerRows
  const colsCount = explicitCols !== undefined ? Number(explicitCols) || 0 : 0
  if (rowsCount > 0) content.headerRows = rowsCount
  if (colsCount > 0) content.headerCols = colsCount
  return tableBlock(content, tableAttrs['data-text'])
}

function htmlCell(inner: string, attrs: Record<string, string>, ctx: ReadContext): Cell {
  const span = (value: string | undefined) => {
    const number = Number(value)
    return Number.isInteger(number) && number > 1 ? number : 1
  }
  const styleAlign = /text-align\s*:\s*(left|center|right|justify)/i.exec(attrs['style'] ?? '')?.[1]?.toLowerCase()
  const align = attrs['data-align'] ?? attrs['align'] ?? styleAlign
  return {
    type: 'tableCell',
    props: cellProps({
      colspan: span(attrs['colspan']),
      rowspan: span(attrs['rowspan']),
      textAlignment: align && ALIGNMENTS.has(align) ? align : 'left',
      ...(attrs['data-text'] ? { textColor: attrs['data-text'] } : {}),
      ...(attrs['data-background'] ? { backgroundColor: attrs['data-background'] } : {}),
    }),
    content: cellContent(inner, ctx),
  }
}

/** Cell content is Markdown on one line; anything with more structure is flattened to its text. */
function cellContent(inner: string, ctx: ReadContext): InlineItem[] {
  if (!inner.trim()) return []
  if (ctx.depth > MAX_DEPTH) return plainContent(inner)
  const tree: Root = parseMarkdown(inner, { tableBudget: ctx.tableBudget })
  const cellCtx: ReadContext = { ...ctx, source: inner, depth: ctx.depth + 1 }
  const blocks = tree.children
  if (blocks.length === 1 && blocks[0]!.type === 'paragraph') return readInline(blocks[0].children, cellCtx)
  if (blocks.length === 1 && blocks[0]!.type === 'html' && isBreaksOnly(blocks[0].value))
    return breaksContent(blocks[0].value)
  const items: InlineItem[] = []
  for (const block of readFlow(blocks, cellCtx)) {
    const content = Array.isArray(block.content) ? (block.content as InlineItem[]) : []
    if (items.length && content.length) items.push({ type: 'text', text: '\n', styles: {} })
    items.push(...content)
  }
  return items
}
