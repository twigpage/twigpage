import { escapeHtml, shortHash } from './html.ts'

/**
 * Collects the CSS that would otherwise sit in `style` attributes and `<style>` elements (Shiki colours, KaTeX
 * metrics, Mermaid diagrams, column widths). A published page then needs neither, so it works under a Content
 * Security Policy of `default-src 'self'`, which blocks inline styles.
 */
export class StyleSheet {
  private readonly rules = new Map<string, string>()
  private readonly blocks = new Set<string>()

  /** Class name for a declaration list. `!important` keeps the precedence an inline style had. */
  classFor(declarations: string): string {
    const normalised = declarations
      .split(';')
      .map((d) => d.trim())
      .filter((d) => d.includes(':'))
      .map((d) => (/!important\s*$/i.test(d) ? d : `${d} !important`))
      .join(';')
    const name = `s-${shortHash(normalised)}`
    if (!this.rules.has(name)) this.rules.set(name, normalised)
    return name
  }

  addRaw(css: string): void {
    this.blocks.add(css)
  }

  css(): string {
    const out: string[] = [...this.blocks]
    for (const [name, declarations] of [...this.rules].sort(([a], [b]) => a.localeCompare(b)))
      out.push(`.${name}{${declarations}}`)
    return out.join('\n')
  }
}

const decode = (value: string): string =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')

const TAG = /<([a-zA-Z][\w:-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g
const ATTRIBUTE = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

/** Moves `style="…"` attributes into classes and `<style>` elements into the sheet. */
export function externaliseStyles(html: string, sheet: StyleSheet): string {
  const withoutStyleElements = html.replace(/<style[^>]*>([\s\S]*?)<\/style>/gi, (_, css: string) => {
    sheet.addRaw(decode(css))
    return ''
  })
  return withoutStyleElements.replace(TAG, (whole, name: string, rawAttrs: string, selfClose: string) => {
    if (!/\sstyle\s*=/i.test(rawAttrs)) return whole
    const attrs: [string, string | undefined][] = []
    let style = ''
    for (const match of rawAttrs.matchAll(ATTRIBUTE)) {
      const key = match[1]!
      const value = match[2] ?? match[3] ?? match[4]
      if (key.toLowerCase() === 'style') style = decode(value ?? '')
      else attrs.push([key, value === undefined ? undefined : decode(value)])
    }
    if (style.trim()) {
      const name = sheet.classFor(style)
      const existing = attrs.find(([key]) => key.toLowerCase() === 'class')
      if (existing) existing[1] = `${existing[1] ?? ''} ${name}`.trim()
      else attrs.push(['class', name])
    }
    const rendered = attrs.map(([key, value]) => (value === undefined ? ` ${key}` : ` ${key}="${escapeHtml(value)}"`))
    return `<${name}${rendered.join('')}${selfClose ? ' /' : ''}>`
  })
}
