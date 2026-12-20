import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { join, normalize } from 'node:path'
import { type Browser, chromium } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type PublishTest, paragraph, publishTest } from './support.ts'

/**
 * A site published by the application, served with clean addresses under a strict Content Security Policy and opened
 * in Chromium: nothing may leave the host, nothing may be refused, and the search must work.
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
  xml: 'application/xml',
}
// A 1×1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

describe('a published site in a browser', () => {
  let t: PublishTest
  let server: Server
  let browser: Browser
  let origin = ''

  beforeAll(async () => {
    if (!CHROMIUM) throw new Error('This test needs Chromium (looked in /usr/bin).')
    t = await publishTest({ config: { CHROMIUM_PATH: CHROMIUM } })
    const root = await t.page('Handbook', null, [paragraph('Welcome to the handbook.')])
    const guide = await t.page('Configuration guide', root.id, [paragraph('How to configure the spaceship engine.')])
    const image = await t.app.ctx.files.store(t.admin.actor, {
      pageId: guide.id,
      name: 'dot.png',
      mime: 'image/png',
      body: PNG,
    })
    await t.admin.ok('POST', `/pages/${guide.id}/edits`, {
      operations: [
        {
          op: 'append',
          blocks: [
            { type: 'image', props: { url: image.ref, caption: 'A dot' } },
            { type: 'mermaid', content: [{ type: 'text', text: 'graph TD; A-->B', styles: {} }] },
            {
              type: 'codeBlock',
              props: { language: 'typescript' },
              content: [{ type: 'text', text: 'const a = 1', styles: {} }],
            },
          ],
        },
      ],
    })
    await t.page('Glossary', root.id, [paragraph('Words and their meaning.')])
    const site = await t.site(root.id)
    await t.publish()
    const [run] = await t.runs(site.id)
    expect(run).toMatchObject({ status: 'succeeded' })
    expect(run!.warnings).toEqual([])

    const base = join(t.folder, 'site')
    server = createServer(async (request, response) => {
      let path = normalize(decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname)).replace(/^\/+/, '')
      if (path === '') path = 'index.html'
      const read = (p: string) => readFile(join(base, p)).catch(() => null)
      let body = await read(path)
      if (!body && !path.includes('.')) {
        body = await read(`${path}.html`)
        path = `${path}.html`
      }
      response.writeHead(body ? 200 : 404, {
        'content-type': TYPES[(body ? path : 'x.html').split('.').pop()!] ?? 'application/octet-stream',
        'content-security-policy': CSP,
      })
      response.end(body ?? (await read('404.html')))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    browser = await chromium.launch({
      executablePath: CHROMIUM,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    })
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
    await t?.close()
  })

  async function open(path: string) {
    const context = await browser.newContext()
    const page = await context.newPage()
    const problems: string[] = []
    const requests: string[] = []
    page.on('request', (request) => requests.push(request.url()))
    page.on('console', (message) => {
      if (/Content Security Policy|Refused to/i.test(message.text())) problems.push(message.text())
    })
    page.on('pageerror', (error) => problems.push(String(error)))
    page.on('requestfailed', (request) => problems.push(`failed: ${request.url()}`))
    await page.goto(`${origin}/${path}`, { waitUntil: 'networkidle' })
    return { page, context, problems, requests }
  }

  it('loads pages with image, diagram and code without leaving the host', async () => {
    for (const path of ['', 'configuration-guide', 'glossary', 'no-such-page']) {
      const { page, context, problems, requests } = await open(path)
      expect(problems, path).toEqual([])
      expect(
        requests.filter((url) => !url.startsWith(origin) && !url.startsWith('data:')),
        path,
      ).toEqual([])
      if (path === 'configuration-guide') {
        expect(await page.$eval('figure img', (img) => (img as HTMLImageElement).naturalWidth)).toBe(1)
        expect(await page.$('figure.tp-diagram svg')).not.toBeNull()
      }
      await context.close()
    }
  })

  it('finds pages with the search box', async () => {
    const { page, context, problems, requests } = await open('')
    await page.fill('#tp-search input', 'spaceship')
    await page.waitForSelector('.pagefind-ui__result-link', { timeout: 15_000 })
    const links = await page.$$eval('.pagefind-ui__result-link', (as) => as.map((a) => a.getAttribute('href')))
    expect(links[0]).toMatch(/^\/configuration-guide/)
    expect(problems).toEqual([])
    expect(requests.filter((url) => !url.startsWith(origin) && !url.startsWith('data:'))).toEqual([])
    await context.close()
  })
})
