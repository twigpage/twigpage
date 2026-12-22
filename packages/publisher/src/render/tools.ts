import { createRequire } from 'node:module'
import katex from 'katex'
import { createHighlighter } from 'shiki'
import type { DiagramRenderer } from '../types.ts'
import { escapeHtml, shortHash } from './html.ts'

/** Editor language ids that Shiki names differently. */
const SHIKI_NAMES: Record<string, string> = { docker: 'docker', vb: 'vb', bat: 'bat', text: 'text' }
const THEMES = { light: 'github-light-default', dark: 'github-dark-default' } as const

/**
 * Highlights code at build time. Colours come out as CSS variables for the light and the dark theme; the style
 * sheet turns them into classes, and the site CSS picks the variable that fits the visitor's colour scheme.
 */
export async function createCodeHighlighter(languages: Iterable<string>) {
  const wanted = new Set<string>()
  for (const language of languages) wanted.add(SHIKI_NAMES[language] ?? language)
  wanted.delete('text')
  const highlighter = await createHighlighter({ themes: [THEMES.light, THEMES.dark], langs: [] })
  for (const language of wanted) {
    try {
      await highlighter.loadLanguage(language as never)
    } catch {
      // Unknown to Shiki: such code is shown without colours.
    }
  }
  const loaded = new Set(highlighter.getLoadedLanguages())
  return {
    highlight(code: string, language: string): string {
      const name = SHIKI_NAMES[language] ?? language
      return highlighter.codeToHtml(code, {
        lang: loaded.has(name) ? name : 'text',
        themes: THEMES,
        defaultColor: false,
      })
    },
    dispose: () => highlighter.dispose(),
  }
}

/** Formulas as HTML (laid out with the bundled KaTeX fonts) plus MathML for assistive technology. */
export function renderMath(source: string, display: boolean): string {
  try {
    return katex.renderToString(source, {
      displayMode: display,
      throwOnError: false,
      output: 'htmlAndMathml',
      trust: false,
      strict: 'ignore',
      maxSize: 50,
      maxExpand: 500,
    })
  } catch (error) {
    // KaTeX reports parse errors inline; anything else is shown as the source.
    return `<code class="tp-math-error" title="${escapeHtml(String(error))}">${escapeHtml(source)}</code>`
  }
}

const require = createRequire(import.meta.url)

export interface MermaidRendererOptions {
  /** Chromium to use. Default: the browser Playwright knows, else the usual system paths. */
  executablePath?: string
  timeoutMs?: number
}

const SYSTEM_BROWSERS = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']

/**
 * Renders Mermaid diagrams to SVG at export time in a headless Chromium, with the local Mermaid bundle and no
 * network. Visitors get finished SVG: no script, no 3 MB bundle, and nothing that a strict Content Security Policy
 * would block, because the publisher moves the diagram's styles into the site style sheet.
 */
export async function createMermaidRenderer(
  options: MermaidRendererOptions = {},
): Promise<DiagramRenderer & { close(): Promise<void> }> {
  const { chromium } = await import('playwright-core')
  const { existsSync } = await import('node:fs')
  const executablePath = options.executablePath ?? SYSTEM_BROWSERS.find((path) => existsSync(path))
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  })
  const timeout = options.timeoutMs ?? 30_000
  return {
    async render(sources) {
      const context = await browser.newContext({ offline: true, javaScriptEnabled: true })
      try {
        const page = await context.newPage()
        page.setDefaultTimeout(timeout)
        await page.route('**/*', (route) => route.abort())
        await page.setContent('<!doctype html><html><body></body></html>')
        await page.addScriptTag({ path: require.resolve('mermaid/dist/mermaid.min.js') })
        // Ids follow from the source, so the same diagram gives the same SVG in every run.
        const items = sources.map((source) => ({ id: `mermaid-${shortHash(source)}`, source }))
        return await page.evaluate(async (list: { id: string; source: string }[]) => {
          const mermaid = (globalThis as unknown as { mermaid: MermaidApi }).mermaid
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme: 'neutral',
            fontFamily: 'system-ui, sans-serif',
            // Gantt charts take the width of the page they are drawn in; at the width of the content column
            // (46rem) their text stays readable instead of being scaled down.
            gantt: { useWidth: 736 },
          })
          const results: ({ svg: string } | { error: string })[] = []
          for (let i = 0; i < list.length; i++) {
            try {
              const { svg } = await mermaid.render(list[i]!.id, list[i]!.source)
              results.push({ svg })
            } catch (error) {
              results.push({ error: String((error as Error)?.message ?? error) })
            }
          }
          return results
        }, items)
      } finally {
        await context.close()
      }
    },
    close: () => browser.close(),
  }
}

interface MermaidApi {
  initialize(config: Record<string, unknown>): void
  render(id: string, source: string): Promise<{ svg: string }>
}
