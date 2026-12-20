import { existsSync } from 'node:fs'
import { type Browser, chromium } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SESSION_COOKIE } from '../../src/auth/sessions.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { createPage, FakeDocs, png, upload } from './support.ts'

/** What a real browser does with hostile files: images work in `<img>`, nothing runs. */
describe('files in a browser', () => {
  let app: TestApp
  let user: TestUser
  let pageId: string
  let browser: Browser

  beforeAll(async () => {
    app = await createTestApp({ listen: true, services: { docs: new FakeDocs().service() } })
    user = await app.user('Editor')
    pageId = await createPage(app, await app.space({ [user.id]: 'full' }))
    // A browser of the system if there is one; otherwise the one Playwright manages.
    const system = ['/usr/bin/chromium', '/usr/bin/chromium-browser'].find((path) => existsSync(path))
    browser = await chromium.launch({
      ...(system ? { executablePath: process.env.CHROMIUM_PATH ?? system } : {}),
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    })
  })
  afterAll(async () => {
    await browser?.close()
    await app.close()
  })

  it('shows SVG in an image without running its script, and never renders HTML', async () => {
    const svg = await upload(app, user, pageId, {
      name: 'logo.svg',
      body: Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30" onload="parent.hacked=1"><script>parent.hacked=2;fetch("/hacked")</script><rect width="40" height="30" fill="red"/></svg>',
      ),
    })
    const html = await upload(app, user, pageId, {
      name: 'cat.png',
      body: Buffer.from('<html><script>fetch("/hacked")</script></html>'),
    })
    const image = await upload(app, user, pageId, { name: 'p.png', body: png(1, 1) })
    expect([svg.body.mime, html.body.mime, image.body.mime]).toEqual(['image/svg+xml', 'text/html', 'image/png'])

    const origin = new URL(app.url).origin
    const context = await browser.newContext({ acceptDownloads: false })
    await context.addCookies([{ name: SESSION_COOKIE, value: user.cookie.split('=')[1]!, url: origin }])
    const hacked: string[] = []
    await context.route(`${origin}/hacked`, async (route) => {
      hacked.push(route.request().url())
      await route.fulfill({ status: 204 })
    })
    // A page of the same origin, as the web app would be.
    await context.route(`${origin}/test.html`, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: `<img id="svg" src="/api/v1/files/${svg.body.id}/logo.svg"><iframe src="/api/v1/files/${html.body.id}"></iframe><iframe src="/api/v1/files/${svg.body.id}"></iframe>`,
      }),
    )
    const page = await context.newPage()
    const dialogs: string[] = []
    page.on('dialog', (dialog) => {
      dialogs.push(dialog.message())
      void dialog.dismiss()
    })
    await page.goto(`${origin}/test.html`)
    await page.waitForFunction(() => (document.getElementById('svg') as HTMLImageElement).complete)
    const size = await page.evaluate(() => {
      const img = document.getElementById('svg') as HTMLImageElement
      return { width: img.naturalWidth, height: img.naturalHeight }
    })
    expect(size).toEqual({ width: 40, height: 30 })
    await page.waitForTimeout(500)
    expect(await page.evaluate(() => (window as unknown as { hacked?: number }).hacked)).toBeUndefined()

    // Opened directly, the files are downloads and do not render.
    for (const id of [svg.body.id, html.body.id]) {
      const direct = await context.newPage()
      await direct.goto(`${origin}/api/v1/files/${id}`).catch((error: Error) => {
        expect(error.message).toMatch(/Download is starting|net::ERR_ABORTED/)
      })
      await direct.waitForTimeout(300)
      await direct.close()
    }
    expect(hacked).toEqual([])
    expect(dialogs).toEqual([])
    await context.close()
  })
})
