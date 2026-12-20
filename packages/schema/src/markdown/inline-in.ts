import type { Definition, Html, Node, PhrasingContent, RootContent } from 'mdast'
import { isSafeUrl } from '../api/safety.ts'
import type { TextDirective } from './ast.ts'
import type { InlineItem, LinkItem, NodeItem, Styles, TextItem } from './model.ts'
import { flattenText, type TableBudget } from './parse.ts'
import { joinLines, readPrefixAttributes } from './syntax.ts'

export interface ReadContext {
  source: string
  definitions: Map<string, Definition>
  depth: number
  /** Table cells the document may still have, shared by the parses of HTML table cells. */
  tableBudget: TableBudget
  /** Tells the writer of the Markdown what could not be taken over. */
  warn: (message: string) => void
  /** The content becomes plain text, so formulas stay as they were written. */
  plain?: boolean
}

/** Warns about attributes that mean nothing here, so that they do not vanish without a word. */
export function checkAttributes(
  where: string,
  attrs: Record<string, unknown> | null | undefined,
  known: readonly string[],
  ctx: ReadContext,
) {
  for (const name of Object.keys(attrs ?? {}))
    if (!known.includes(name)) ctx.warn(`${where}: the attribute "${shorten(name)}" is not known and was left out.`)
}

export const shorten = (text: string): string => (text.length > 60 ? `${text.slice(0, 60)}…` : text)

export const normaliseLabel = (label: string): string => label.toLowerCase().replace(/\s+/g, ' ').trim()

const BR = /^<br\s*\/?>$/i
const COMMENT = /^<!--[\s\S]*?-->$/
const STYLE_TAGS: Record<string, string> = {
  b: 'bold',
  strong: 'bold',
  i: 'italic',
  em: 'italic',
  s: 'strike',
  del: 'strike',
  strike: 'strike',
  u: 'underline',
  ins: 'underline',
  code: 'code',
  tt: 'code',
  mark: 'mark',
}
/** Tags that only format or structure; their content stays, the tags go. Any other tag is kept as text. */
const IGNORED_TAGS = new Set([
  'span',
  'kbd',
  'sup',
  'sub',
  'small',
  'big',
  'abbr',
  'cite',
  'q',
  'var',
  'samp',
  'font',
  'p',
  'div',
  'section',
  'article',
  'center',
  'details',
  'summary',
  'figure',
  'figcaption',
  'dfn',
  'time',
  'bdi',
  'bdo',
  'wbr',
  'nobr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
])

/** Collects inline items and merges neighbours with equal styles, like the editor does. */
export class InlineBuilder {
  readonly items: InlineItem[] = []
  private htmlBreaks = 0
  private other = false

  text(text: string, styles: Styles, href: string | undefined) {
    if (!text) return
    this.other = true
    const item: TextItem = { type: 'text', text, styles: { ...styles } }
    if (href !== undefined) {
      const last = this.items.at(-1)
      if (last?.type === 'link' && last.href === href) return pushText(last.content, item)
      this.items.push({ type: 'link', href, content: [item] } satisfies LinkItem)
      return
    }
    pushText(this.items, item)
  }

  htmlBreak(styles: Styles, href: string | undefined, plain: boolean) {
    const before = this.other
    this.text('\n', styles, href)
    if (plain) {
      this.htmlBreaks++
      this.other = before
    }
  }

  node(node: NodeItem) {
    this.other = true
    this.items.push(node)
  }

  /** Strips one `@` written before a user mention. */
  dropTrailingAt() {
    const last = this.items.at(-1)
    if (last?.type === 'text' && last.text.endsWith('@')) {
      last.text = last.text.slice(0, -1)
      if (!last.text) this.items.pop()
    }
  }

  /** Content made only of `<br>` stands for one line break less; a single `<br>` is empty content. */
  finish(): InlineItem[] {
    if (!this.other && this.htmlBreaks > 0) {
      const text = '\n'.repeat(this.htmlBreaks - 1)
      return text ? [{ type: 'text', text, styles: {} }] : []
    }
    return this.items
  }
}

const isPlain = (styles: Styles): boolean => Object.keys(styles).length === 0

function pushText(list: InlineItem[] | TextItem[], item: TextItem) {
  const last = list.at(-1)
  if (last?.type === 'text' && sameStyles(last.styles, item.styles)) {
    last.text += item.text
    return
  }
  ;(list as InlineItem[]).push(item)
}

export function sameStyles(a: Styles, b: Styles): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => a[key] === b[key])
}

interface HtmlState {
  counts: Record<string, number>
  /** Open `<a>` tags; undefined for one whose address was refused. */
  links: (string | undefined)[]
}

interface Walk {
  ctx: ReadContext
  out: InlineBuilder
  html: HtmlState
}

/** Converts phrasing content. Soft line breaks become spaces, as in every renderer. */
export function readInline(nodes: readonly Node[], ctx: ReadContext): InlineItem[] {
  const out = new InlineBuilder()
  const walk: Walk = { ctx, out, html: { counts: {}, links: [] } }
  for (const node of nodes) phrasing(node as PhrasingContent, {}, undefined, walk)
  return out.finish()
}

function effective(styles: Styles, html: HtmlState): Styles {
  const result: Styles = { ...styles }
  for (const [tag, count] of Object.entries(html.counts)) {
    if (count <= 0) continue
    if (tag === 'mark') result['backgroundColor'] = result['backgroundColor'] ?? 'yellow'
    else result[tag] = true
  }
  return result
}

function phrasing(node: PhrasingContent | RootContent, styles: Styles, href: string | undefined, walk: Walk) {
  const { out, html } = walk
  const link = href ?? html.links.at(-1)
  switch (node.type) {
    case 'text':
      out.text(joinLines(node.value), effective(styles, html), link)
      return
    case 'emphasis':
      return children(node.children, { ...styles, italic: true }, href, walk)
    case 'strong':
      return children(node.children, { ...styles, bold: true }, href, walk)
    case 'delete':
      return children(node.children, { ...styles, strike: true }, href, walk)
    case 'inlineCode':
      out.text(node.value, { ...effective(styles, html), code: true }, link)
      return
    case 'break':
      out.text('\n', effective(styles, html), link)
      return
    case 'inlineMath':
      // The text of a link holds no formulas in the editor; it keeps what was written.
      if (walk.ctx.plain || link !== undefined) out.text(node.data?.source || node.value, effective(styles, html), link)
      else out.node({ type: 'inlineMath', props: { source: node.value } })
      return
    case 'link':
      return linkNode(node.url, node.children, styles, walk)
    case 'linkReference': {
      const definition = walk.ctx.definitions.get(normaliseLabel(node.identifier))
      if (definition) return linkNode(definition.url, node.children, styles, walk)
      return children(node.children, styles, href, walk)
    }
    case 'image':
      // Images inside text have no inline form in the editor: keep them reachable as a link.
      if (link !== undefined) out.text(node.alt ?? '', effective(styles, html), link)
      else out.text(node.alt || node.url, effective(styles, html), safeLink(node.url))
      return
    case 'imageReference': {
      const definition = walk.ctx.definitions.get(normaliseLabel(node.identifier))
      out.text(node.alt ?? '', effective(styles, html), link ?? safeLink(definition?.url))
      return
    }
    case 'footnoteReference':
      out.text(`[${node.label ?? node.identifier}]`, effective(styles, html), link)
      return
    case 'html':
      return htmlNode(node, styles, href, walk)
    case 'textDirective':
      return textDirective(node, styles, href, walk)
    default:
      if ('children' in node && Array.isArray(node.children))
        return children(node.children as PhrasingContent[], styles, href, walk)
      if ('value' in node && typeof node.value === 'string') out.text(node.value, effective(styles, html), link)
  }
}

/**
 * Links a browser could run (`javascript:` and the like) lose the link and keep their text. A line break in an address
 * is encoded, as the writer has to do it, so that the address stays the same from then on.
 */
const safeLink = (url: string | undefined): string | undefined =>
  url !== undefined && isSafeUrl(url, 'link')
    ? url.replace(/[\r\n]/g, (char) => (char === '\n' ? '%0A' : '%0D'))
    : undefined

function children(nodes: readonly PhrasingContent[], styles: Styles, href: string | undefined, walk: Walk) {
  for (const child of nodes) phrasing(child, styles, href, walk)
}

function linkNode(url: string, nodes: readonly PhrasingContent[], styles: Styles, walk: Walk) {
  if (url.startsWith('page:')) {
    const target = url.slice(5)
    const hash = target.indexOf('#')
    walk.out.node({
      type: 'pageMention',
      props:
        hash >= 0
          ? { pageId: target.slice(0, hash), blockId: target.slice(hash + 1) }
          : { pageId: target, blockId: '' },
    })
    return
  }
  if (url.startsWith('user:')) {
    walk.out.dropTrailingAt()
    walk.out.node({ type: 'userMention', props: { userId: url.slice(5) } })
    return
  }
  children(nodes, styles, safeLink(url), walk)
}

function htmlNode(node: Html, styles: Styles, href: string | undefined, walk: Walk) {
  const value = node.value.trim()
  if (COMMENT.test(value)) return
  if (BR.test(value)) {
    const effectiveStyles = effective(styles, walk.html)
    const link = href ?? walk.html.links.at(-1)
    walk.out.htmlBreak(effectiveStyles, link, isPlain(effectiveStyles) && link === undefined)
    return
  }
  const tag = /^<(\/?)([A-Za-z][A-Za-z0-9-]*)(\s[^>]*)?\/?>$/.exec(value)
  if (tag) {
    const closing = tag[1] === '/'
    const name = tag[2]!.toLowerCase()
    const style = Object.hasOwn(STYLE_TAGS, name) ? STYLE_TAGS[name] : undefined
    if (style) {
      const counts = walk.html.counts
      counts[style] = Math.max(0, (counts[style] ?? 0) + (closing ? -1 : 1))
      return
    }
    if (name === 'a') {
      if (closing) walk.html.links.pop()
      else {
        const target =
          /href\s*=\s*"([^"]*)"|href\s*=\s*'([^']*)'/i
            .exec(tag[3] ?? '')
            ?.slice(1)
            .find(Boolean) ?? ''
        walk.html.links.push(safeLink(target))
      }
      return
    }
    if (IGNORED_TAGS.has(name)) return
  }
  walk.out.text(node.value, effective(styles, walk.html), href ?? walk.html.links.at(-1))
}

function textDirective(node: TextDirective, styles: Styles, href: string | undefined, walk: Walk) {
  const attrs = node.attributes ?? {}
  switch (node.name) {
    case 'color': {
      checkAttributes(':color', attrs, ['text', 'background'], walk.ctx)
      const next = { ...styles }
      if (attrs['text']) next['textColor'] = attrs['text']
      if (attrs['background']) next['backgroundColor'] = attrs['background']
      return children(node.children, next, href, walk)
    }
    case 'date':
      checkAttributes(':date', attrs, ['end'], walk.ctx)
      walk.out.node({
        type: 'dateMention',
        props: { date: plainText(node.children, walk.ctx), end: attrs['end'] ?? '' },
      })
      return
    default:
      // Not ours, for example `key:value` in prose: keep exactly what was written.
      walk.out.text(sourceOf(node, walk.ctx), effective(styles, walk.html), href ?? walk.html.links.at(-1))
  }
}

/** What was written for a node we do not interpret: its recorded source, or else its text. */
export function sourceOf(node: Node, _ctx: ReadContext): string {
  const source = (node.data as { source?: unknown } | undefined)?.source
  return typeof source === 'string' ? source : flattenText(node)
}

/** Plain text of a label: what the reader sees, with `<br>` as line breaks. */
export function plainText(nodes: readonly Node[], ctx: ReadContext): string {
  return readInline(nodes, { ...ctx, plain: true })
    .map((item) =>
      item.type === 'text'
        ? item.text
        : item.type === 'link'
          ? item.content.map((part) => part.text).join('')
          : item.type === 'dateMention'
            ? (item.props['date'] ?? '')
            : '',
    )
    .join('')
}

/**
 * Takes our `{key=value}` prefix from the start of inline content. It only counts when the `{` was written as is,
 * not escaped, so text that starts with a brace survives.
 */
export function takePrefix(
  nodes: readonly PhrasingContent[],
  allowed: ReadonlySet<string>,
  ctx: ReadContext,
): { attrs: Record<string, string>; nodes: PhrasingContent[] } {
  const first = nodes[0]
  if (first?.type !== 'text' || !(first.data as { rawBrace?: boolean } | undefined)?.rawBrace)
    return { attrs: {}, nodes: [...nodes] }
  const prefix = readPrefixAttributes(first.value, allowed)
  if (!prefix) return { attrs: {}, nodes: [...nodes] }
  const rest = first.value.slice(prefix.length)
  const trimmed: PhrasingContent = { type: 'text', value: rest }
  void ctx
  return { attrs: prefix.attrs, nodes: rest ? [trimmed, ...nodes.slice(1)] : nodes.slice(1) }
}
