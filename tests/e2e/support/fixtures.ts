import { randomBytes } from 'node:crypto'
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  test as base,
  expect,
  type Page,
} from '@playwright/test'
import { waitedForSignInLimit } from './sign-in-limit.ts'

/** The people of the test sign-in provider (`apps/server/src/dev/provider.ts`). */
export type Person = 'Ada Admin' | 'Ben Editor' | 'Cleo Reader' | 'Dan Outsider'

export interface SignedIn {
  page: Page
  context: BrowserContext
  api: Api
  userId: string
}

/** Calls the API with the browser's session cookie and CSRF token, for test setup that is not under test. */
export class Api {
  readonly #request: APIRequestContext
  readonly #csrf: string
  constructor(request: APIRequestContext, csrf: string) {
    this.#request = request
    this.#csrf = csrf
  }

  async call<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const response = await this.#request.fetch(`/api/v1${path}`, {
      method,
      headers: method === 'GET' ? {} : { 'x-csrf-token': this.#csrf },
      data: body === undefined ? undefined : body,
    })
    if (!response.ok()) throw new Error(`${method} ${path}: ${response.status()} ${await response.text()}`)
    return (response.status() === 204 ? undefined : await response.json()) as T
  }

  /** Uploads a file to a page. Returns the address that Markdown on this page uses for it. */
  async upload(pageId: string, file: { name: string; mimeType: string; buffer: Buffer }): Promise<string> {
    const response = await this.#request.post(`/api/v1/pages/${pageId}/files`, {
      headers: { 'x-csrf-token': this.#csrf },
      multipart: { file },
    })
    if (!response.ok()) throw new Error(`Upload: ${response.status()} ${await response.text()}`)
    return ((await response.json()) as { ref: string }).ref
  }

  createSpace(name: string, grants: unknown[] = []) {
    return this.call<{ id: string; name: string }>('POST', '/spaces', { name, grants })
  }

  createPage(spaceId: string, title: string, extra: { parentId?: string; markdown?: string } = {}) {
    return this.call<{ id: string; title: string }>('POST', '/pages', { spaceId, title, ...extra })
  }
}

/**
 * Matches the address of a page. The title of the page usually stands in front of the id (`/p/<title>-<id>`), and only
 * the id says which page it is.
 */
export const addressOf = (pageId: string) => new RegExp(`/p/(?:[^/?#]*-)?${pageId}(?:[?#]|$)`)

/** The id of the page a browser shows: the last 36 characters of the path. */
export const shownPageId = (page: Page): string => new URL(page.url()).pathname.slice(-36)

/** A short unique suffix, so that tests can share one database without seeing each other's data. */
export const unique = (prefix: string) => `${prefix} ${randomBytes(3).toString('hex')}`

/** The app is ready: the sidebar is there, or on a phone the button that opens it. */
const ready = (page: Page) =>
  expect(
    page.getByTestId('account-menu').or(page.getByRole('button', { name: /^(open menu|menü öffnen)$/i })),
  ).toBeVisible()

export async function signIn(page: Page, person: Person): Promise<void> {
  await page.goto('/sign-in')
  const { origin } = new URL(page.url())
  await page.getByRole('link', { name: /sign in|anmelden/i }).click()
  const inApp = (url: URL) => url.origin === origin && !/^\/(sign-in|api)/.test(url.pathname)
  if (await waitedForSignInLimit(page, (url) => url.origin !== origin || inApp(url))) return signIn(page, person)
  // The provider does not ask again who it is if it still knows the person.
  if (!inApp(new URL(page.url()))) {
    await page.getByRole('button', { name: new RegExp(person) }).click()
    if (await waitedForSignInLimit(page, inApp)) return signIn(page, person)
  }
  await ready(page)
}

/** Reloads and waits until the app has loaded the session again, so that shortcuts and live updates work. */
export async function reloadApp(page: Page): Promise<void> {
  await page.reload()
  await ready(page)
}

/** How many times slower the processor of every browser is. Finds mistakes that only show on slow computers. */
export const SLOWER_BY = Number(process.env.E2E_CPU_SLOWDOWN ?? 1)

/** What the Content Security Policy stopped in the browsers of the running test: in production it would be missing. */
let stoppedByPolicy: string[] = []
const watchPolicy = async (context: BrowserContext) => {
  context.on('console', (message) => {
    if (message.type() === 'error' && message.text().includes('Content Security Policy'))
      stoppedByPolicy.push(message.text().slice(0, 300))
  })
  // The browser writes nothing to the console when the page catches what was stopped, such as a probe for `eval`.
  // Other browsers do, so the page's own report of the violation counts as well.
  await context.addInitScript(() =>
    document.addEventListener('securitypolicyviolation', (event) =>
      console.error(
        `Content Security Policy: ${event.effectiveDirective} stopped ${event.blockedURI} in ${event.sourceFile}:${event.lineNumber}`,
      ),
    ),
  )
}

export async function newPerson(
  browser: Browser,
  baseURL: string,
  person: Person,
  options: BrowserContextOptions = {},
): Promise<SignedIn> {
  const context = await browser.newContext({
    baseURL,
    locale: 'en-US',
    viewport: { width: 1440, height: 900 },
    ...options,
  })
  await watchPolicy(context)
  const page = await context.newPage()
  if (SLOWER_BY > 1) {
    const session = await context.newCDPSession(page)
    await session.send('Emulation.setCPUThrottlingRate', { rate: SLOWER_BY })
  }
  await signIn(page, person)
  const me = await (await context.request.get('/api/v1/me')).json()
  return { page, context, api: new Api(context.request, me.csrfToken), userId: me.user.id }
}

interface Fixtures {
  /**
   * Signs in a person in their own browser context; closed after the test. Language, size and touch are those of the
   * Playwright project, unless `options` says something else.
   */
  as: (person: Person, options?: BrowserContextOptions) => Promise<SignedIn>
  /** Runs for every test: nothing the app does may be stopped by its own Content Security Policy. */
  policy: undefined
}

export const test = base.extend<Fixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright requires the destructuring pattern for fixtures
  baseURL: async ({}, use) => {
    const url = process.env.E2E_BASE_URL
    if (!url) throw new Error('E2E_BASE_URL is missing: run the tests through playwright.config.ts')
    await use(url)
  },
  policy: [
    async ({ context }, use) => {
      stoppedByPolicy = []
      await watchPolicy(context)
      await use(undefined)
      expect(stoppedByPolicy, 'stopped by the Content Security Policy').toEqual([])
    },
    { auto: true },
  ],
  as: async ({ browser, baseURL, locale, viewport, hasTouch, isMobile }, use) => {
    const opened: BrowserContext[] = []
    await use(async (person, options) => {
      const signedIn = await newPerson(browser, baseURL!, person, {
        locale,
        viewport,
        hasTouch,
        isMobile,
        ...options,
      })
      opened.push(signedIn.context)
      return signedIn
    })
    await Promise.all(opened.map((context) => context.close()))
  },
})

export { expect }

/** The tree row of a page in the sidebar. */
export const treeItem = (page: Page, title: string) => page.getByRole('treeitem', { name: title, exact: true })

/** The sidebar section of a space. */
export const spaceSection = (page: Page, spaceId: string) =>
  page.locator(`[data-testid="space-section"][data-space-id="${spaceId}"]`)

/**
 * Scrolls a space's section into the sidebar's view. The tree is virtualised: rows outside the visible part of the
 * sidebar are not rendered, so earlier tests' spaces can push a new space's rows out of reach.
 */
export async function showSpace(page: Page, spaceId: string): Promise<void> {
  const section = spaceSection(page, spaceId)
  // Pages of other spaces that are still loading would push it away again.
  await expect(section).toBeAttached()
  await expect(page.locator('.tp-tree-skeleton')).toHaveCount(0)
  // Other tests add pages above it at the same time, which moves it.
  await expect(async () => {
    await section.evaluate((element) => element.scrollIntoView({ block: 'start' }))
    await expect(section).toBeInViewport({ timeout: 500 })
  }).toPass({ timeout: 10_000 })
}
