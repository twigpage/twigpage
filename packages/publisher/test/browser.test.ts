import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { type Browser, chromium } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMermaidRenderer } from '../src/render/tools.ts'
import { buildSite } from '../src/site/build.ts'
import type { SiteResult } from '../src/types.ts'
import { block, h, memoryFiles, p, page, sampleSite, settings, text } from './fixtures.ts'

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
/** A site full of long words, coloured blocks and wide tables, for phones. */
let narrow: SiteResult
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
  narrow = await buildSite(narrowSite())
  const sites = {
    handbook: new Map(result.files.map((file) => [file.path, file.content])),
    narrow: new Map(narrow.files.map((file) => [file.path, file.content])),
  }
  server = createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname)
    const files = pathname.startsWith('/narrow') ? sites.narrow : sites.handbook
    let path = pathname.replace(/^\/(handbook|narrow)\/?/, '')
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

const LONG = 'Donaudampfschifffahrtsgesellschaftskapitaensmuetzenabzeichenherstellerinnungsversammlung'
const ADDRESS = `https://example.com/${'a-very-long-path-without-spaces/'.repeat(6)}end`

function narrowSite() {
  const columns = ['Done', 'Owner', 'Notes', 'Address', 'Due', 'Area', 'Team'].map((name, i) => ({ id: `c${i}`, name }))
  const values = { c0: true, c1: 'Alex', c2: 'Short', c3: ADDRESS, c4: '2026-12-01', c5: 'Operations', c6: 'Platform' }
  const coloured = (type: string, value: string, extra: Record<string, unknown> = {}) =>
    block(type, [text(value)], { backgroundColor: 'yellow', ...extra })
  const root = page('n-root', null, `Notes on ${LONG}`, [
    h(1, `Heading with ${LONG}`),
    p(`A paragraph with ${LONG} and ${ADDRESS} in it.`),
    block('bulletListItem', [text(`A list item with ${LONG}`)]),
    block('quote', [text(`A quote with ${LONG}`)]),
    block('callout', [text(`A callout with ${LONG}`)], { icon: '💡' }),
    coloured('paragraph', 'A paragraph on a coloured background.'),
    coloured('heading', 'A coloured heading', { level: 2 }),
    coloured('bulletListItem', 'A coloured list item'),
    coloured('checkListItem', 'A coloured task', { checked: true }),
    block('table', {
      type: 'tableContent',
      rows: [{ cells: [[text('Word')], [text(LONG)]] }, { cells: [[text('Address')], [text(ADDRESS)]] }],
    }),
    block('databaseView', [], { databaseId: 'db-wide', viewId: 'v' }),
  ])
  return {
    site: settings({ name: 'Narrow', baseUrl: 'https://docs.example.com/narrow' }),
    pages: [root, page('n-child', 'n-root', `${LONG} ${LONG}`, [p('Below.')])],
    databaseViews: [
      {
        databaseId: 'db-wide',
        viewId: 'v',
        title: `Tasks ${LONG}`,
        columns: [{ id: 'title', name: 'Task' }, ...columns],
        rows: [1, 2, 3].map((n) => ({ pageId: null, title: `Task ${n}`, values })),
      },
    ],
    files: memoryFiles({}),
    userNames: {},
    previousManifest: null,
    search: false,
  }
}

const PAGES = ['', 'getting-started', 'reference/formulas-and-diagrams', 'reference/glossary', 'missing-page']

async function open(path: string, colorScheme: 'light' | 'dark' = 'light', width = 1280, site = 'handbook') {
  const context = await browser!.newContext({ colorScheme, viewport: { width, height: 900 } })
  const page = await context.newPage()
  const problems: string[] = []
  page.on('console', (message) => {
    if (/Content Security Policy|Refused to/i.test(message.text())) problems.push(message.text())
  })
  page.on('pageerror', (error) => problems.push(String(error)))
  page.on('requestfailed', (request) => problems.push(`failed: ${request.url()}`))
  await page.goto(`${origin}/${site}/${path}`, { waitUntil: 'networkidle' })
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

  it('keeps long words, coloured blocks and wide tables within the width of a phone', async () => {
    expect(narrow.warnings).toEqual([])
    for (const path of ['', narrow.pages.find((x) => x.pageId === 'n-child')!.path.replace(/\.html$/, '')]) {
      const { page, context, problems } = await open(path, 'light', 390, 'narrow')
      const widths = await page.evaluate(() => ({
        page: document.documentElement.scrollWidth,
        window: window.innerWidth,
      }))
      expect(widths.page, `/${path}`).toBeLessThanOrEqual(widths.window)
      expect(problems).toEqual([])
      if (path === '') {
        // A wide table scrolls in its own box; the text of the checkbox cells stays inside it.
        const database = await page.$eval('.tp-database', (box) => ({
          scroll: box.scrollWidth,
          width: box.clientWidth,
        }))
        expect(database.scroll).toBeGreaterThan(database.width)
        const padding = await page.$$eval('.tp-content [class*="tp-bg-"]:not(.tp-callout):not(.tp-tag)', (all) =>
          all.map((element) => [element.tagName, getComputedStyle(element).paddingLeft]),
        )
        expect(padding.map(([tag]) => tag)).toEqual(['P', 'H3', 'LI', 'LI'])
        for (const [tag, value] of padding) expect(Number.parseFloat(value!), tag).toBeGreaterThan(4)
        // The checkbox of a coloured task keeps clear of the edge and of the text.
        const check = await page.$eval('.tp-check[class*="tp-bg-"]', (item) => {
          const box = item.getBoundingClientRect()
          const mark = item.querySelector('.tp-checkbox')!.getBoundingClientRect()
          return {
            left: mark.left - box.left,
            gap: box.left + Number.parseFloat(getComputedStyle(item).paddingLeft) - mark.right,
          }
        })
        expect(check.left).toBeGreaterThan(4)
        expect(check.gap).toBeGreaterThan(4)
      }
      await context.close()
    }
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
