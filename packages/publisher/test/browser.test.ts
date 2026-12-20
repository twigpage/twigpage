import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { type Browser, chromium } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMermaidRenderer } from '../src/render/tools.ts'
import { buildSite } from '../src/site/build.ts'
import type { SiteResult } from '../src/types.ts'
import { sampleSite } from './fixtures.ts'

/**
 * Real-browser checks of a built site: it works under a strict Content Security Policy, diagrams are drawn,
 * search finds pages, and axe-core finds no accessibility problems in light and dark mode.
 */
const CHROMIUM = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((path) =>
  existsSync(path),
)
const CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data:; base-uri 'none'; form-action 'none'"
const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css',
  js: 'text/javascript',
  png: 'image/png',
  woff2: 'font/woff2',
  json: 'application/json',
}

let result: SiteResult
let server: Server | undefined
let browser: Browser | undefined
let origin = ''

beforeAll(async () => {
  if (!CHROMIUM) throw new Error('These tests need Chromium (looked in /usr/bin).')
  const diagrams = await createMermaidRenderer({ executablePath: CHROMIUM })
  try {
    result = await buildSite({ ...sampleSite(), diagrams, search: true })
  } finally {
    await diagrams.close()
  }
  const files = new Map(result.files.map((file) => [file.path, file.content]))
  server = createServer((request, response) => {
    let path = decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname).replace(/^\/handbook\/?/, '')
    if (path === '') path = 'index.html'
    if (!files.has(path) && files.has(`${path}.html`)) path = `${path}.html`
    const body = files.get(path)
    response.writeHead(body ? 200 : 404, {
      'content-type': TYPES[(body ? path : 'x.html').split('.').pop()!] ?? 'application/octet-stream',
      'content-security-policy': CSP,
    })
    response.end(body ?? files.get('404.html'))
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  browser = await chromium.launch({
    executablePath: CHROMIUM,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  })
}, 120_000)

afterAll(async () => {
  await browser?.close()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
})

const PAGES = ['', 'getting-started', 'reference/formulas-and-diagrams', 'reference/glossary', 'missing-page']

async function open(path: string, colorScheme: 'light' | 'dark' = 'light', width = 1280) {
  const context = await browser!.newContext({ colorScheme, viewport: { width, height: 900 } })
  const page = await context.newPage()
  const problems: string[] = []
  page.on('console', (message) => {
    if (/Content Security Policy|Refused to/i.test(message.text())) problems.push(message.text())
  })
  page.on('pageerror', (error) => problems.push(String(error)))
  page.on('requestfailed', (request) => problems.push(`failed: ${request.url()}`))
  await page.goto(`${origin}/handbook/${path}`, { waitUntil: 'networkidle' })
  return { page, context, problems }
}

interface AxeResult {
  violations: { id: string; nodes: { target: unknown }[] }[]
}

describe('published site in a browser', () => {
  it('draws diagrams as SVG without script', () => {
    expect(result.warnings).toEqual([])
    const file = result.files.find((f) => f.path === 'reference/formulas-and-diagrams.html')
    const html = new TextDecoder().decode(file?.content ?? undefined)
    expect(html).toMatch(/<figure class="tp-diagram"><svg[^>]+id="mermaid-[a-z0-9]+"/)
    expect(html).not.toMatch(/<script>|<style/)
  })

  it('loads every page under a strict policy without errors', async () => {
    for (const path of PAGES) {
      const { context, problems } = await open(path)
      expect(problems, path).toEqual([])
      await context.close()
    }
  })

  it('finds pages with the search box, offline', async () => {
    const { page, context, problems } = await open('')
    await page.fill('#tp-search input', 'configuration')
    await page.waitForSelector('.pagefind-ui__result-link', { timeout: 15_000 })
    const links = await page.$$eval('.pagefind-ui__result-link', (as) => as.map((a) => a.getAttribute('href')))
    expect(links[0]).toMatch(/^\/handbook\/getting-started/)
    // Link-only pages are not in the index: their words find nothing.
    await page.fill('#tp-search input', 'reachable')
    await page.waitForFunction(
      () => document.querySelector('.pagefind-ui__message')?.textContent?.includes('reachable'),
      null,
      {
        timeout: 15_000,
      },
    )
    expect(await page.$$('.pagefind-ui__result-link')).toHaveLength(0)
    expect(problems).toEqual([])
    await context.close()
  })

  it('opens the menu on phones without script and stacks columns', async () => {
    const { page, context } = await open('getting-started', 'light', 390)
    expect(await page.isVisible('#tp-navigation')).toBe(false)
    await page.click('label[for="tp-nav-toggle"]')
    expect(await page.isVisible('#tp-navigation')).toBe(true)
    const columns = await page.$$eval('.tp-column', (cs) => cs.map((c) => c.getBoundingClientRect().left))
    expect(new Set(columns).size).toBe(1)
    await context.close()
  })

  it('has no accessibility violations (axe-core, WCAG 2.1 AA), light and dark', async () => {
    const axe = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8')
    for (const scheme of ['light', 'dark'] as const) {
      for (const path of PAGES) {
        const { page, context } = await open(path, scheme)
        // Evaluated through the debugging protocol, which the page's policy does not restrict.
        await page.evaluate(axe)
        const violations = await page.evaluate(async () => {
          const engine = (globalThis as unknown as { axe: { run(options: object): Promise<AxeResult> } }).axe
          const outcome = await engine.run({
            runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] },
          })
          return outcome.violations.map((v) => `${v.id}: ${v.nodes.map((n) => JSON.stringify(n.target)).join(' ')}`)
        })
        expect(violations, `${scheme} /${path}`).toEqual([])
        await context.close()
      }
    }
  })
})
