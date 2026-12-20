import { slugify } from '@twigpage/schema/api'
import type { Texts } from '../site/i18n.ts'
import type { Block, CellValue, ResolvedDatabaseView } from '../types.ts'
import { attr, classes, colourClass, escapeHtml, safeHref, shortHash } from './html.ts'
import { pageRefOf, renderInline } from './inline.ts'

/** The same rule as for page addresses in the application: one way to turn a title into an address. */
export { slugify }

export interface FileAsset {
  href: string
  name: string
  size: number
  mimeType: string
  width: number | null
  height: number | null
}

export interface Heading {
  level: number
  text: string
  id: string
}

/** What block rendering needs to know about the rest of the site. Everything is resolved before rendering starts. */
export interface RenderContext {
  texts: Texts
  language: string
  /**
   * Relative address of a published page (with `#block` when given), or null when it is not published, or is
   * link-only and this page must not name it. `pageTitle` follows the same rule.
   */
  pageLink(pageId: string, blockId?: string): string | null
  pageTitle(pageId: string): string | undefined
  /** Published children of the page being rendered, without link-only ones that it must not name. */
  childPages(): { title: string; icon: string | null; href: string }[]
  file(fileId: string): FileAsset | undefined
  databaseView(databaseId: string, viewId: string): ResolvedDatabaseView | undefined
  /** SVG of a Mermaid diagram, or undefined when it could not be rendered. */
  diagram(source: string): string | undefined
  userName(userId: string): string | undefined
  highlight(code: string, language: string): string
  math(source: string, display: boolean): string
  warn(message: string): void
  /** Block ids that some page links to; those blocks get an anchor. */
  anchors: ReadonlySet<string>
  /** Headings of the page, filled while rendering. */
  headings: Heading[]
  /** Ids used on the page, to keep heading anchors unique. */
  usedIds: Set<string>
}

/** Marker replaced by the table of contents once all headings of the page are known. */
export const TOC_MARKER = '<!--tp:toc-->'

const str = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)
const props = (block: Block): Record<string, unknown> => block.props ?? {}

const plain = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((item) => (typeof item === 'string' ? item : str((item as { text?: unknown })?.text))).join('')
}

/** Text without markup, for anchors and the table of contents. */
export function inlineText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((item) => {
      if (typeof item === 'string') return item
      const value = item as { type?: string; text?: unknown; content?: unknown; props?: Record<string, unknown> }
      if (value.type === 'text') return str(value.text)
      if (value.type === 'link') return inlineText(value.content)
      if (value.type === 'dateMention') return str(value.props?.['date'])
      if (value.type === 'inlineMath') return str(value.props?.['source'])
      return ''
    })
    .join('')
}

const textClasses = (block: Block, ...extra: (string | null)[]): string => {
  const p = props(block)
  const align = str(p['textAlignment'])
  return classes(
    ...extra,
    align && align !== 'left' && ['center', 'right', 'justify'].includes(align) ? `tp-align-${align}` : null,
    colourClass('c', p['textColor']),
    colourClass('bg', p['backgroundColor']),
  )
}

const anchorAttr = (block: Block, ctx: RenderContext): string =>
  block.id && ctx.anchors.has(block.id) ? attr('id', block.id) : ''

const inline = (block: Block, ctx: RenderContext): string => renderInline(block.content, ctx)

/** Renders blocks to HTML. Consecutive list items become one list. */
export function renderBlocks(blocks: readonly Block[], ctx: RenderContext, depth = 0): string {
  let html = ''
  let i = 0
  while (i < blocks.length) {
    const block = blocks[i]!
    if (block.type === 'bulletListItem' || block.type === 'checkListItem' || block.type === 'numberedListItem') {
      const ordered = block.type === 'numberedListItem'
      const items: Block[] = []
      while (i < blocks.length) {
        const next = blocks[i]!
        // A change of list type, or a number set on a later item, starts a new list.
        if (next.type !== block.type || (items.length && ordered && typeof props(next)['start'] === 'number')) break
        items.push(next)
        i++
      }
      html += renderList(items, ordered, ctx, depth)
      continue
    }
    html += renderBlock(block, ctx, depth)
    i++
  }
  return html
}

function renderList(items: Block[], ordered: boolean, ctx: RenderContext, depth: number): string {
  const start = props(items[0]!)['start']
  const checklist = items[0]!.type === 'checkListItem'
  const open = ordered
    ? `<ol${typeof start === 'number' && start !== 1 ? attr('start', start) : ''}>`
    : `<ul${checklist ? ' class="tp-checklist"' : ''}>`
  const body = items
    .map((item) => {
      const children = item.children?.length ? renderBlocks(item.children, ctx, depth + 1) : ''
      if (item.type === 'checkListItem') {
        const checked = props(item)['checked'] === true
        return `<li${anchorAttr(item, ctx)}${textClasses(item, 'tp-check', checked ? 'tp-checked' : null)}><span class="tp-checkbox" aria-hidden="true"></span><span class="tp-sr">${escapeHtml(checked ? ctx.texts.done : ctx.texts.open)}: </span>${inline(item, ctx)}${children}</li>`
      }
      return `<li${anchorAttr(item, ctx)}${textClasses(item)}>${inline(item, ctx)}${children}</li>`
    })
    .join('')
  return `${open}${body}${ordered ? '</ol>' : '</ul>'}`
}

const nested = (block: Block, ctx: RenderContext, depth: number): string =>
  block.children?.length ? `<div class="tp-indent">${renderBlocks(block.children, ctx, depth + 1)}</div>` : ''

function renderBlock(block: Block, ctx: RenderContext, depth: number): string {
  if (depth > 40) return ''
  const p = props(block)
  switch (block.type) {
    case 'paragraph': {
      const content = inline(block, ctx)
      return `<p${anchorAttr(block, ctx)}${textClasses(block)}>${content || '<br>'}</p>${nested(block, ctx, depth)}`
    }
    case 'heading':
      return heading(block, ctx, depth)
    case 'toggleListItem':
      return `<details${anchorAttr(block, ctx)}${textClasses(block, 'tp-toggle')}><summary>${inline(block, ctx)}</summary>${renderBlocks(block.children ?? [], ctx, depth + 1)}</details>`
    case 'quote':
      return `<blockquote${anchorAttr(block, ctx)}${textClasses(block)}><p>${inline(block, ctx)}</p>${renderBlocks(block.children ?? [], ctx, depth + 1)}</blockquote>`
    case 'codeBlock':
      return `<div${anchorAttr(block, ctx)} class="tp-code">${ctx.highlight(plain(block.content), str(p['language'], 'text'))}</div>${nested(block, ctx, depth)}`
    case 'mermaid':
      return mermaid(block, ctx) + nested(block, ctx, depth)
    case 'math':
      return `<div${anchorAttr(block, ctx)} class="tp-math">${ctx.math(plain(block.content), true)}</div>${nested(block, ctx, depth)}`
    case 'table':
      return table(block, ctx) + nested(block, ctx, depth)
    case 'image':
    case 'video':
    case 'audio':
    case 'file':
      return media(block, ctx) + nested(block, ctx, depth)
    case 'divider':
      return '<hr>'
    case 'callout': {
      const icon = str(p['icon'], '💡')
      return `<div${anchorAttr(block, ctx)} role="note"${classes('tp-callout', colourClass('bg', p['backgroundColor'] ?? 'gray'), colourClass('c', p['textColor']))}><span class="tp-callout-icon" aria-hidden="true">${escapeHtml(icon)}</span><div class="tp-callout-body"><p>${inline(block, ctx)}</p>${renderBlocks(block.children ?? [], ctx, depth + 1)}</div></div>`
    }
    case 'columnList':
      return columns(block, ctx, depth)
    case 'column':
      return renderBlocks(block.children ?? [], ctx, depth + 1)
    case 'databaseView':
      return databaseView(block, ctx) + nested(block, ctx, depth)
    case 'bookmark':
      return bookmark(block, ctx) + nested(block, ctx, depth)
    case 'tableOfContents':
      return TOC_MARKER
    case 'childPages': {
      const children = ctx.childPages()
      if (!children.length) return ''
      return `<ul class="tp-child-pages">${children
        .map(
          (child) =>
            `<li><a href="${escapeHtml(child.href)}">${child.icon ? `<span class="tp-icon" aria-hidden="true">${escapeHtml(child.icon)}</span> ` : ''}${escapeHtml(child.title)}</a></li>`,
        )
        .join('')}</ul>`
    }
    case 'unknown': {
      const text = str(p['text'])
      if (!text) {
        ctx.warn(`Left out unsupported content (${str(p['kind'], 'unknown')}).`)
        return nested(block, ctx, depth)
      }
      return `<div class="tp-unknown">${escapeHtml(text)}</div>${nested(block, ctx, depth)}`
    }
    default:
      ctx.warn(`Left out a block of unknown type "${block.type}".`)
      return nested(block, ctx, depth)
  }
}

function uniqueId(base: string, ctx: RenderContext): string {
  const start = base || 'section'
  let id = start
  for (let n = 2; ctx.usedIds.has(id); n++) id = `${start}-${n}`
  ctx.usedIds.add(id)
  return id
}

function heading(block: Block, ctx: RenderContext, depth: number): string {
  const p = props(block)
  // The page title is the only h1; headings in the content move one level down.
  const level = Math.min(6, Math.max(1, Number(p['level']) || 1) + 1)
  const text = inlineText(block.content)
  const id = uniqueId(slugify(text), ctx)
  ctx.headings.push({ level, text, id })
  const blockAnchor = block.id && ctx.anchors.has(block.id) ? `<span id="${escapeHtml(block.id)}"></span>` : ''
  const body = `<h${level} id="${escapeHtml(id)}"${textClasses(block)}>${blockAnchor}${inline(block, ctx)}<a class="tp-anchor" href="#${escapeHtml(id)}" aria-hidden="true" tabindex="-1" data-pagefind-ignore>#</a></h${level}>`
  if (p['isToggleable'] === true)
    return `<details class="tp-toggle tp-toggle-heading" open><summary>${body}</summary>${renderBlocks(block.children ?? [], ctx, depth + 1)}</details>`
  return body + nested(block, ctx, depth)
}

function mermaid(block: Block, ctx: RenderContext): string {
  const source = plain(block.content)
  const svg = ctx.diagram(source)
  if (svg !== undefined)
    return `<figure${anchorAttr(block, ctx)} class="tp-diagram">${svg}<figcaption class="tp-sr">${escapeHtml(ctx.texts.diagram)}</figcaption></figure>`
  return `<div${anchorAttr(block, ctx)} class="tp-code">${ctx.highlight(source, 'text')}</div>`
}

interface TableCell {
  props?: { backgroundColor?: string; textColor?: string; textAlignment?: string; colspan?: number; rowspan?: number }
  content?: unknown
  type?: string
}

function table(block: Block, ctx: RenderContext): string {
  const content = (block.content ?? {}) as {
    rows?: { cells?: unknown[] }[]
    headerRows?: number
    headerCols?: number
  }
  const headerRows = content.headerRows ?? 0
  const headerCols = content.headerCols ?? 0
  const rows = (content.rows ?? []).map((row, r) => {
    let column = 0
    const cells = (row.cells ?? []).map((raw) => {
      const cell: TableCell =
        raw && typeof raw === 'object' && (raw as TableCell).type === 'tableCell'
          ? (raw as TableCell)
          : { content: raw }
      const cp = cell.props ?? {}
      const header = r < headerRows || column < headerCols
      column += cp.colspan ?? 1
      const tag = header ? 'th' : 'td'
      const scope = header ? attr('scope', r < headerRows ? 'col' : 'row') : ''
      const align = cp.textAlignment && cp.textAlignment !== 'left' ? `tp-align-${cp.textAlignment}` : null
      return `<${tag}${scope}${(cp.colspan ?? 1) > 1 ? attr('colspan', cp.colspan) : ''}${(cp.rowspan ?? 1) > 1 ? attr('rowspan', cp.rowspan) : ''}${classes(align, colourClass('c', cp.textColor), colourClass('bg', cp.backgroundColor))}>${renderInline(cell.content, ctx)}</${tag}>`
    })
    return `<tr>${cells.join('')}</tr>`
  })
  const head = rows.slice(0, headerRows)
  const body = rows.slice(headerRows)
  return `<div${anchorAttr(block, ctx)} class="tp-table" role="region" tabindex="0"${attr('aria-label', ctx.texts.table)}><table${classes(colourClass('c', props(block)['textColor']))}>${head.length ? `<thead>${head.join('')}</thead>` : ''}<tbody>${body.join('')}</tbody></table></div>`
}

function media(block: Block, ctx: RenderContext): string {
  const p = props(block)
  const url = str(p['url'])
  const caption = str(p['caption'])
  const name = str(p['name'])
  const fileId = url.startsWith('tp-file:') ? url.slice('tp-file:'.length) : null
  const asset = fileId ? ctx.file(fileId) : undefined
  const align = str(p['textAlignment'])
  const figureClasses = classes(
    'tp-figure',
    `tp-${block.type}`,
    align === 'center' || align === 'right' ? `tp-align-${align}` : null,
    colourClass('bg', p['backgroundColor']),
  )
  const figcaption = caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ''
  if (!asset) {
    // Media from other hosts would be loaded by the visitor's browser: offer a link instead.
    const href = fileId ? null : safeHref(url)
    if (fileId) ctx.warn(`Left out a missing file (${fileId}).`)
    if (!href) return caption || name ? `<p class="tp-file">${escapeHtml(caption || name)}</p>` : ''
    return `<p class="tp-file"><a href="${escapeHtml(href)}" rel="noopener">${escapeHtml(caption || name || url)}</a></p>`
  }
  const href = escapeHtml(asset.href)
  const width =
    typeof p['previewWidth'] === 'number' && p['previewWidth'] > 0 ? Math.round(p['previewWidth']) : asset.width
  const height = width && asset.width && asset.height ? Math.round((asset.height * width) / asset.width) : asset.height
  switch (block.type) {
    case 'image':
      return `<figure${anchorAttr(block, ctx)}${figureClasses}><img src="${href}"${attr('alt', caption)}${attr('width', width)}${attr('height', height)} loading="lazy" decoding="async">${figcaption}</figure>`
    case 'video':
      return `<figure${anchorAttr(block, ctx)}${figureClasses}><video src="${href}" controls preload="metadata"${attr('width', width)}${attr('height', height)}${attr('aria-label', caption || name || null)}></video>${figcaption}</figure>`
    case 'audio':
      return `<figure${anchorAttr(block, ctx)}${figureClasses}><audio src="${href}" controls preload="metadata"${attr('aria-label', caption || name || null)}></audio>${figcaption}</figure>`
    default:
      return `<p${anchorAttr(block, ctx)}${classes('tp-file', colourClass('bg', p['backgroundColor']))}><a href="${href}" download="${escapeHtml(asset.name)}"><span aria-hidden="true">📎</span> ${escapeHtml(caption || name || asset.name)}</a> <span class="tp-file-size">${escapeHtml(formatSize(asset.size, ctx.language))}</span></p>`
  }
}

export function formatSize(bytes: number, language: string): string {
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${new Intl.NumberFormat(language, { maximumFractionDigits: unit ? 1 : 0 }).format(value)} ${units[unit]}`
}

function columns(block: Block, ctx: RenderContext, depth: number): string {
  const columnBlocks = (block.children ?? []).filter((child) => child.type === 'column')
  if (columnBlocks.length < 2)
    return renderBlocks(
      columnBlocks.flatMap((c) => c.children ?? []),
      ctx,
      depth + 1,
    )
  const widths = columnBlocks.map((column) => {
    const width = Number(props(column)['width'])
    return Number.isFinite(width) && width > 0 ? width : 1
  })
  // The widths become a class through the style sheet; phones stack the columns.
  const template = `grid-template-columns:${widths.map((w) => `minmax(0,${Number(w.toFixed(3))}fr)`).join(' ')}`
  return `<div${anchorAttr(block, ctx)} class="tp-columns" style="${escapeHtml(template)}">${columnBlocks
    .map((column) => `<div class="tp-column">${renderBlocks(column.children ?? [], ctx, depth + 1)}</div>`)
    .join('')}</div>`
}

function cellValue(value: CellValue, ctx: RenderContext): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean')
    return value
      ? `<span aria-hidden="true">☑</span><span class="tp-sr">${escapeHtml(ctx.texts.done)}</span>`
      : `<span aria-hidden="true">☐</span><span class="tp-sr">${escapeHtml(ctx.texts.open)}</span>`
  if (typeof value === 'number') return escapeHtml(new Intl.NumberFormat(ctx.language).format(value))
  if (typeof value === 'string') return escapeHtml(value)
  if (Array.isArray(value))
    return value
      .map((v) => cellValue(v, ctx))
      .filter(Boolean)
      .join(', ')
  const item = value as { text: string; color?: string; pageId?: string; href?: string }
  const text = escapeHtml(item.text)
  if (item.pageId) {
    const link = ctx.pageLink(item.pageId)
    return link ? `<a href="${escapeHtml(link)}">${text}</a>` : text
  }
  if (item.href) {
    const href = safeHref(item.href)
    return href ? `<a href="${escapeHtml(href)}" rel="noopener">${text}</a>` : text
  }
  if (item.color) return `<span${classes('tp-tag', colourClass('bg', item.color))}>${text}</span>`
  return text
}

function databaseView(block: Block, ctx: RenderContext): string {
  const p = props(block)
  const view = ctx.databaseView(str(p['databaseId']), str(p['viewId']))
  if (!view) {
    ctx.warn(`Left out a database view that is not available (${str(p['databaseId'])}).`)
    return ''
  }
  // Internal properties are never passed in; dropping them here as well costs nothing.
  const columns = view.columns.filter((column) => !column.internal)
  const [titleColumn, ...rest] = columns
  const head = `<tr>${columns.map((column) => `<th scope="col">${escapeHtml(column.name)}</th>`).join('')}</tr>`
  const rows = view.rows.map((row) => {
    const link = row.pageId ? ctx.pageLink(row.pageId) : null
    const title = link ? `<a href="${escapeHtml(link)}">${escapeHtml(row.title)}</a>` : escapeHtml(row.title)
    const cells = rest.map((column) => `<td>${cellValue(row.values[column.id] ?? null, ctx)}</td>`)
    return `<tr>${titleColumn ? `<th scope="row">${title}</th>` : ''}${cells.join('')}</tr>`
  })
  const empty = rows.length
    ? ''
    : `<tr><td${attr('colspan', Math.max(1, columns.length))}>${escapeHtml(ctx.texts.noRows)}</td></tr>`
  const id = `db-${shortHash(`${view.databaseId}/${view.viewId}`)}`
  return `<div${anchorAttr(block, ctx)} class="tp-table tp-database" role="region" tabindex="0" aria-labelledby="${id}"><table><caption id="${id}">${escapeHtml(view.title)}</caption><thead>${head}</thead><tbody>${rows.join('')}${empty}</tbody></table></div>`
}

function bookmark(block: Block, ctx: RenderContext): string {
  const p = props(block)
  const page = pageRefOf(str(p['url']))
  if (page) {
    const link = ctx.pageLink(page.pageId, page.blockId)
    const name = ctx.pageTitle(page.pageId)
    // The card carries the title of the page, so nothing of it stays when the page must not be named.
    if (link === null || name === undefined) return ''
    return `<a${anchorAttr(block, ctx)} class="tp-bookmark" href="${escapeHtml(link)}"><span class="tp-bookmark-title">${escapeHtml(name)}</span></a>`
  }
  const href = safeHref(str(p['url']))
  const title = str(p['title']) || str(p['url'])
  const description = str(p['description'])
  if (!href) return title ? `<p>${escapeHtml(title)}</p>` : ''
  let host = ''
  try {
    host = new URL(href).host
  } catch {
    // mailto: and tel: have no host; the title is enough.
  }
  return `<a${anchorAttr(block, ctx)} class="tp-bookmark" href="${escapeHtml(href)}" rel="noopener"><span class="tp-bookmark-title">${escapeHtml(title)}</span>${description ? `<span class="tp-bookmark-text">${escapeHtml(description)}</span>` : ''}${host ? `<span class="tp-bookmark-host">${escapeHtml(host)}</span>` : ''}</a>`
}

/** Table of contents of the headings found on the page. */
export function renderToc(headings: readonly Heading[], label: string): string {
  if (!headings.length) return ''
  const min = Math.min(...headings.map((h) => h.level))
  return `<nav class="tp-toc"${attr('aria-label', label)}><ul>${headings
    .map(
      (h) =>
        `<li${classes(`tp-toc-${Math.min(3, h.level - min + 1)}`)}><a href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`,
    )
    .join('')}</ul></nav>`
}
