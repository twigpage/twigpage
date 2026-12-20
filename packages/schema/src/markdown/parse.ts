import MarkdownIt, { type Token } from 'markdown-it'
import footnote from 'markdown-it-footnote'
import type { Parent, PhrasingContent, Root, RootContent, TableCell, TableRow } from 'mdast'
import type { ContainerDirective, LeafDirective, TextDirective } from './ast.ts'
import { directivePlugin } from './directives.ts'

/*
 * markdown-it does the tokenising: it is several times faster than the alternatives, which matters for pages with
 * thousands of blocks. Its tokens are turned into an mdast tree, the common syntax-tree format that the rest of the
 * reader works on.
 */

const md = new MarkdownIt('default', { html: true, linkify: true, typographer: false })
// The plugin's type package describes an older markdown-it; the runtime API it uses is unchanged.
md.use(footnote as unknown as Parameters<typeof md.use>[0])
md.use(directivePlugin)
// Links are stored exactly as written; the publisher and the editor decide what is safe to open.
md.normalizeLink = (url: string) => url
md.normalizeLinkText = (url: string) => url
md.validateLink = () => true
// Addresses without a protocol, like `www.example.com`, stay text; `https://…` becomes a link.
md.linkify.set({ fuzzyLink: false })
// Two slashes before a word are a comment or a path far more often than an address without its protocol.
md.linkify.add('//', null)
// Footnotes that nothing refers to are normally dropped; here they are kept at the end, like the others.
md.core.ruler.before('footnote_tail', 'unused_footnotes', (state) => {
  const footnotes = (state.env as { footnotes?: { refs?: Record<string, number>; list?: unknown[] } }).footnotes
  for (const [key, id] of Object.entries(footnotes?.refs ?? {})) {
    if (id >= 0) continue
    footnotes!.list ??= []
    footnotes!.refs![key] = footnotes!.list.push({ label: key.slice(1), count: 0 }) - 1
  }
})

/**
 * Table cells one document may have. Reading costs about 2 KB per cell, so a table filling the 5 MB request limit
 * needed several GB and crashed the process. Tables beyond the budget stay text. Shared with the HTML tables in
 * `block-in.ts` through the parse environment.
 */
export const MAX_TABLE_CELLS = 50_000
export interface TableBudget {
  /** Cells still allowed in this document. */
  cells: number
}
/** markdown-it's parse environment; it also keeps references and footnotes there, so each parse needs its own. */
export interface MarkdownEnv {
  tableBudget?: TableBudget
  [key: string | symbol]: unknown
}
export const tableBudget = (): TableBudget => ({ cells: MAX_TABLE_CELLS })

const tableRule = md.block.ruler.__rules__.find((rule) => rule.name === 'table')!
// `at` replaces the function on the same rule object, so the original is kept here first.
const gfmTable = tableRule.fn
md.block.ruler.at(
  'table',
  (state, startLine, endLine, silent) => {
    if (!gfmTable(state, startLine, endLine, true)) return false
    if (silent) return true
    const env = state.env as MarkdownEnv
    env.tableBudget ??= tableBudget()
    const left = env.tableBudget.cells
    const delimiter = state.src.slice(state.bMarks[startLine + 1], state.eMarks[startLine + 1])
    const columns = delimiter.split('|').length
    // The header row counts too; the body ends where the budget does, and the rows after it are read as text.
    const bodyRows = Math.floor(left / columns) - 1
    if (bodyRows < 0) return false
    if (!gfmTable(state, startLine, Math.min(endLine, startLine + 2 + bodyRows), false)) return false
    env.tableBudget.cells = left - columns * (state.line - startLine - 1)
    return true
  },
  { alt: [...tableRule.alt] },
)

interface Meta {
  attrs?: Record<string, string>
  source?: string
  label?: unknown
  id?: unknown
  directiveLabel?: boolean
}
const meta = (token: Token): Meta => (token.meta ?? {}) as Meta
const attr = (token: Token, name: string): string | null => {
  const value = token.attrGet(name)
  return value === null ? null : String(value)
}

/** The syntax tree. `unused` is called with the name of every link definition (`[name]: address`) no link refers to. */
export function parseMarkdown(markdown: string, env: MarkdownEnv = {}, unused?: (label: string) => void): Root {
  const tokens = md.parse(markdown, env)
  if (unused && env['references']) unusedDefinitions(tokens, Object.keys(env['references']), unused)
  const [children] = readBlocks(tokens, 0, undefined)
  return { type: 'root', children }
}

/** Reads text that stands within a line, where no blocks can begin. */
export function parseInline(markdown: string): PhrasingContent[] {
  const [token] = md.parseInline(markdown, {})
  return token ? readInline(token) : []
}

function unusedDefinitions(tokens: Token[], defined: string[], report: (label: string) => void) {
  const labels = new Set(defined)
  for (const token of tokens) for (const child of token.children ?? []) labels.delete(String(meta(child).label))
  for (const label of labels) report(label)
}

/** Text a node shows, for places where the structure cannot be kept. */
export function flattenText(node: unknown): string {
  if (!node || typeof node !== 'object') return ''
  const value = (node as { value?: unknown }).value
  if (typeof value === 'string') return value
  const children = (node as { children?: unknown[] }).children
  return Array.isArray(children) ? children.map(flattenText).join('') : ''
}

function readBlocks(tokens: Token[], start: number, close: string | undefined): [RootContent[], number] {
  const out: RootContent[] = []
  let i = start
  while (i < tokens.length) {
    const token = tokens[i]!
    if (close !== undefined && token.type === close) return [out, i + 1]
    switch (token.type) {
      case 'paragraph_open': {
        const inline = tokens[i + 1]!
        out.push({ type: 'paragraph', children: readInline(inline), data: { raw: inline.content } as never })
        i += 3
        continue
      }
      case 'heading_open': {
        const inline = tokens[i + 1]!
        const depth = Number(token.tag.slice(1)) as 1 | 2 | 3 | 4 | 5 | 6
        out.push({ type: 'heading', depth, children: readInline(inline), data: { raw: inline.content } as never })
        i += 3
        continue
      }
      case 'hr':
        out.push({ type: 'thematicBreak' })
        break
      case 'blockquote_open': {
        const [children, next] = readBlocks(tokens, i + 1, 'blockquote_close')
        out.push({ type: 'blockquote', children: children as never })
        i = next
        continue
      }
      case 'bullet_list_open':
      case 'ordered_list_open': {
        const ordered = token.type === 'ordered_list_open'
        const [items, next] = readList(tokens, i + 1, ordered ? 'ordered_list_close' : 'bullet_list_close')
        const startAttr = attr(token, 'start')
        out.push({
          type: 'list',
          ordered,
          start: ordered ? (startAttr === null ? 1 : Number(startAttr)) : null,
          children: items,
        })
        i = next
        continue
      }
      case 'fence':
      case 'code_block': {
        const lang = token.type === 'fence' ? (token.info.trim().split(/\s+/)[0] ?? '') : ''
        out.push({ type: 'code', lang: md.utils.unescapeAll(lang) || null, value: withoutFinalNewline(token.content) })
        break
      }
      case 'math_block':
        out.push({ type: 'math', value: withoutFinalNewline(token.content) })
        break
      case 'html_block':
        out.push({ type: 'html', value: withoutFinalNewlines(token.content) })
        break
      case 'table_open': {
        const [table, next] = readTable(tokens, i + 1)
        out.push(table)
        i = next
        continue
      }
      case 'container_directive_open': {
        let next = i + 1
        const children: RootContent[] = []
        const label = tokens[next]
        if (label?.type === 'inline' && meta(label).directiveLabel) {
          children.push({ type: 'paragraph', children: readInline(label), data: { directiveLabel: true } })
          next++
        }
        const [body, after] = readBlocks(tokens, next, 'container_directive_close')
        const node: ContainerDirective = {
          type: 'containerDirective',
          name: token.info,
          attributes: meta(token).attrs ?? {},
          children: [...children, ...body] as never,
        }
        out.push(node)
        i = after
        continue
      }
      case 'leaf_directive': {
        const label = token.children ? readInline(token) : []
        const node: LeafDirective = {
          type: 'leafDirective',
          name: token.info,
          attributes: meta(token).attrs ?? {},
          children: label,
          data: { source: meta(token).source } as never,
        }
        out.push(node)
        break
      }
      case 'footnote_block_open': {
        const [definitions, next] = readFootnotes(tokens, i + 1)
        out.push(...definitions)
        i = next
        continue
      }
      default:
        break
    }
    i++
  }
  return [out, i]
}

const withoutFinalNewline = (content: string): string => (content.endsWith('\n') ? content.slice(0, -1) : content)
/** A loop, not `/\n+$/`: that expression rescans every run of newlines inside the text up to its end (quadratic). */
function withoutFinalNewlines(content: string): string {
  let end = content.length
  while (end > 0 && content.charCodeAt(end - 1) === 0x0a) end--
  return content.slice(0, end)
}

function readList(tokens: Token[], start: number, close: string): [never[], number] {
  const items: RootContent[] = []
  let i = start
  while (i < tokens.length && tokens[i]!.type !== close) {
    if (tokens[i]!.type !== 'list_item_open') {
      i++
      continue
    }
    const [children, next] = readBlocks(tokens, i + 1, 'list_item_close')
    let checked: boolean | null = null
    const first = children[0]
    if (first?.type === 'paragraph') {
      const raw = (first.data as { raw?: string } | undefined)?.raw ?? ''
      const task = /^\[([ xX])\](?:[ \t]+|$)/.exec(raw)
      const head = first.children[0]
      if (task && head?.type === 'text' && head.value.startsWith(task[0].trimEnd())) {
        checked = task[1] !== ' '
        // Spaces after the box are part of the marker; a space written as `&#32;` belongs to the text.
        head.value = head.value.slice(task[0].length)
        markRawBrace(head, raw.slice(task[0].length))
        if (!head.value) first.children.shift()
      }
    }
    items.push({ type: 'listItem', checked, spread: false, children: children as never })
    i = next
  }
  return [items as never[], i + 1]
}

function readTable(tokens: Token[], start: number): [RootContent, number] {
  const rows: TableRow[] = []
  const align: ('left' | 'center' | 'right' | null)[] = []
  let i = start
  let row: TableCell[] | undefined
  while (i < tokens.length && tokens[i]!.type !== 'table_close') {
    const token = tokens[i]!
    if (token.type === 'tr_open') row = []
    if (token.type === 'tr_close' && row) rows.push({ type: 'tableRow', children: row })
    if ((token.type === 'th_open' || token.type === 'td_open') && row) {
      const style = /text-align:(left|center|right)/.exec(attr(token, 'style') ?? '')?.[1] as
        | 'left'
        | 'center'
        | 'right'
        | undefined
      if (rows.length === 0) align.push(style ?? null)
      const inline = tokens[i + 1]
      row.push({ type: 'tableCell', children: inline?.type === 'inline' ? readInline(inline) : [] })
    }
    i++
  }
  return [{ type: 'table', align, children: rows }, i + 1]
}

function readFootnotes(tokens: Token[], start: number): [RootContent[], number] {
  const out: RootContent[] = []
  let i = start
  while (i < tokens.length && tokens[i]!.type !== 'footnote_block_close') {
    const token = tokens[i]!
    if (token.type === 'footnote_open') {
      const label = String(meta(token).label ?? meta(token).id ?? '')
      const [children, next] = readBlocks(tokens, i + 1, 'footnote_close')
      out.push({ type: 'footnoteDefinition', identifier: label, label, children: children as never })
      i = next
      continue
    }
    i++
  }
  return [out, i + 1]
}

/** Marks a leading text node whose `{` was written as is (not `\{`), so it may hold our attributes. */
function markRawBrace(node: PhrasingContent, raw: string): void {
  if (node.type === 'text' && raw.startsWith('{')) node.data = { ...node.data, rawBrace: true } as never
}

function readInline(token: Token): PhrasingContent[] {
  const root: Parent = { type: 'root', children: [] } as unknown as Parent
  const stack: Parent[] = [root]
  const top = () => stack.at(-1)!
  const pushText = (value: string) => {
    const children = top().children as PhrasingContent[]
    const last = children.at(-1)
    if (last?.type === 'text') last.value += value
    else children.push({ type: 'text', value })
  }
  const open = (node: Parent) => {
    ;(top().children as unknown[]).push(node)
    stack.push(node)
  }
  const close = () => {
    if (stack.length > 1) stack.pop()
  }
  for (const child of token.children ?? []) {
    switch (child.type) {
      case 'text':
      case 'text_special':
        pushText(child.content)
        break
      case 'softbreak':
        pushText('\n')
        break
      case 'hardbreak':
        ;(top().children as PhrasingContent[]).push({ type: 'break' })
        break
      case 'code_inline':
        ;(top().children as PhrasingContent[]).push({ type: 'inlineCode', value: child.content })
        break
      case 'math_inline':
        ;(top().children as PhrasingContent[]).push({
          type: 'inlineMath',
          value: child.content,
          data: { source: meta(child).source ?? '' },
        })
        break
      case 'html_inline':
        ;(top().children as PhrasingContent[]).push({ type: 'html', value: child.content })
        break
      case 'strong_open':
        open({ type: 'strong', children: [] } as Parent)
        break
      case 'em_open':
        open({ type: 'emphasis', children: [] } as Parent)
        break
      case 's_open':
        open({ type: 'delete', children: [] } as Parent)
        break
      case 'link_open':
        open({ type: 'link', url: attr(child, 'href') ?? '', title: null, children: [] } as unknown as Parent)
        break
      case 'text_directive_open': {
        const node: TextDirective = {
          type: 'textDirective',
          name: child.info,
          attributes: meta(child).attrs ?? {},
          children: [],
        }
        open(node as unknown as Parent)
        break
      }
      case 'strong_close':
      case 'em_close':
      case 's_close':
      case 'link_close':
      case 'text_directive_close':
        close()
        break
      case 'image':
        ;(top().children as PhrasingContent[]).push({
          type: 'image',
          url: attr(child, 'src') ?? '',
          title: attr(child, 'title'),
          alt: (child.children ?? [])
            .map((c) => (c.type === 'softbreak' || c.type === 'hardbreak' ? '\n' : (meta(c).source ?? c.content)))
            .join(''),
        })
        break
      case 'footnote_ref':
        ;(top().children as PhrasingContent[]).push({
          type: 'footnoteReference',
          identifier: String(meta(child).label ?? meta(child).id ?? ''),
          label: String(meta(child).label ?? meta(child).id ?? ''),
        })
        break
      default:
        if (child.content) pushText(child.content)
    }
  }
  const children = root.children as PhrasingContent[]
  if (children[0]) markRawBrace(children[0], token.content)
  return children
}
