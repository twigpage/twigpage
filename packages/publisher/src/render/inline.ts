import type { RenderContext } from './blocks.ts'
import { classes, colourClass, escapeHtml, safeHref } from './html.ts'

type Styles = Record<string, unknown>
interface Item {
  type?: string
  text?: unknown
  styles?: Styles
  href?: unknown
  content?: unknown
  props?: Record<string, unknown>
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

/** Text with styles. Comment marks and unknown styles are dropped; line breaks become `<br>`. */
function styledText(text: string, styles: Styles | undefined): string {
  let html = escapeHtml(text).replace(/\n/g, '<br>')
  if (!html) return ''
  const s = styles ?? {}
  if (s['code'] === true) html = `<code>${html}</code>`
  if (s['bold'] === true) html = `<strong>${html}</strong>`
  if (s['italic'] === true) html = `<em>${html}</em>`
  if (s['underline'] === true) html = `<u>${html}</u>`
  if (s['strike'] === true) html = `<s>${html}</s>`
  const colour = classes(colourClass('c', s['textColor']), colourClass('bg', s['backgroundColor']))
  if (colour) html = `<span${colour}>${html}</span>`
  return html
}

/** The page a link leads to: `tp-page:<id>#<block>`, as the editor writes it, or `page:<id>#<block>`, as Markdown does. */
export function pageRefOf(href: string): { pageId: string; blockId: string | undefined } | null {
  const match = /^(?:tp-)?page:([^#]+)(?:#(.+))?$/.exec(href)
  return match ? { pageId: match[1]!, blockId: match[2] } : null
}

/** A link to a stored file goes to its published copy; other addresses must be safe for readers. */
function linkTarget(href: string, ctx: RenderContext): string | null {
  if (href.startsWith('tp-file:')) return ctx.file(href.slice('tp-file:'.length))?.href ?? null
  const page = pageRefOf(href)
  return page ? ctx.pageLink(page.pageId, page.blockId) : safeHref(href)
}

function formatDate(value: string, language: string): string {
  const date = new Date(value)
  if (!value || Number.isNaN(date.getTime())) return value
  const withTime = /T\d/.test(value)
  return new Intl.DateTimeFormat(language, {
    dateStyle: 'medium',
    ...(withTime ? { timeStyle: 'short' } : {}),
    timeZone: withTime ? undefined : 'UTC',
  }).format(date)
}

export function renderInline(content: unknown, ctx: RenderContext): string {
  if (typeof content === 'string') return styledText(content, {})
  if (!Array.isArray(content)) return ''
  let html = ''
  for (const raw of content as unknown[]) {
    if (typeof raw === 'string') {
      html += styledText(raw, {})
      continue
    }
    const item = (raw ?? {}) as Item
    switch (item.type) {
      case 'text':
        html += styledText(str(item.text), item.styles)
        break
      case 'link': {
        const inner = renderInline(item.content, ctx)
        const target = linkTarget(str(item.href), ctx)
        // Links to pages that are not published, and unsafe addresses, become plain text.
        html +=
          target === null
            ? inner
            : `<a href="${escapeHtml(target)}"${/^https?:/i.test(target) ? ' rel="noopener"' : ''}>${inner}</a>`
        break
      }
      case 'pageMention': {
        const pageId = str(item.props?.['pageId'])
        const blockId = str(item.props?.['blockId']) || undefined
        const title = ctx.pageTitle(pageId)
        const link = ctx.pageLink(pageId, blockId)
        if (title === undefined) break
        html +=
          link === null
            ? escapeHtml(title)
            : `<a class="tp-page-link" href="${escapeHtml(link)}">${escapeHtml(title)}</a>`
        break
      }
      case 'userMention': {
        const name = ctx.userName(str(item.props?.['userId'])) ?? ctx.texts.unknownUser
        html += `<span class="tp-mention">@${escapeHtml(name)}</span>`
        break
      }
      case 'dateMention': {
        const date = str(item.props?.['date'])
        const end = str(item.props?.['end'])
        const one = (value: string) =>
          `<time datetime="${escapeHtml(value)}">${escapeHtml(formatDate(value, ctx.language))}</time>`
        html += end ? `${one(date)}–${one(end)}` : one(date)
        break
      }
      case 'inlineMath':
        html += ctx.math(str(item.props?.['source']), false)
        break
      default:
        break
    }
  }
  return html
}
