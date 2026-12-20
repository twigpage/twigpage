import { expect, type Locator, type Page, type WebSocketRoute } from '@playwright/test'
import type { SignedIn } from '../../support/fixtures.ts'

/** Helpers for the page editor tests. */

/** A small picture. */
export const picture = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR42mN4YGiIBzGMSmNDAHIefcm8nt6YAAAAAElFTkSuQmCC',
  'base64',
)

export const editorOf = (page: Page): Locator => page.getByTestId('editor-content')

/** Opens a page and waits until its document has been synced once. */
export async function openPage(person: SignedIn, pageId: string): Promise<Page> {
  await person.page.goto(`/p/${pageId}`)
  await expect(person.page.locator('[data-testid="page-editor"][data-synced="true"]')).toBeVisible()
  return person.page
}

/** The text of every top-level and nested block, one entry per block, without other people's cursor labels. */
export function blockTexts(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="editor-content"]')
    if (!root) return []
    return [...root.querySelectorAll('.bn-block-content')].map((block) => {
      const copy = block.cloneNode(true) as HTMLElement
      for (const cursor of copy.querySelectorAll('.bn-collaboration-cursor__base')) cursor.remove()
      return (copy.textContent ?? '').replace(/⁠/g, '')
    })
  })
}

/** Puts the caret at the end of the block with the given index. */
export async function caretAtEnd(page: Page, index: number): Promise<void> {
  const block = editorOf(page).locator('.bn-block-content').nth(index)
  await block.click()
  await page.keyboard.press('End')
}

/** Waits until both people see the same blocks, and returns them. */
export async function converged(a: Page, b: Page): Promise<string[]> {
  let last: string[] = []
  await expect
    .poll(
      async () => {
        const [left, right] = await Promise.all([blockTexts(a), blockTexts(b)])
        last = left
        return JSON.stringify(left) === JSON.stringify(right)
      },
      { timeout: 15_000 },
    )
    .toBe(true)
  return last
}

export const saveState = (page: Page): Locator => page.getByTestId('save-state')

export const mod = process.platform === 'darwin' ? 'Meta' : 'Control'

/** A space where the second person may edit, and a page in it with the given Markdown. */
export async function sharedPage(
  owner: SignedIn,
  others: { userId: string; role: 'view' | 'comment' | 'edit' | 'full' }[],
  title: string,
  markdown?: string,
): Promise<{ spaceId: string; pageId: string }> {
  const space = await owner.api.createSpace(
    `${title} ${Math.random().toString(16).slice(2, 8)}`,
    others.map((other) => ({ subject: { kind: 'user', id: other.userId }, role: other.role })),
  )
  const page = await owner.api.createPage(space.id, title, markdown === undefined ? {} : { markdown })
  return { spaceId: space.id, pageId: page.id }
}

/**
 * Lets a test cut the live connection of a page. Playwright's offline mode does not end open WebSockets, so the
 * connection goes through a route that can drop it and refuse new ones until the network is back.
 */
export async function cuttableConnection(page: Page): Promise<{ cut(): Promise<void>; restore(): Promise<void> }> {
  let offline = false
  const sockets = new Set<{ page: WebSocketRoute; server: WebSocketRoute }>()
  await page.routeWebSocket(/\/collab/, (socket) => {
    if (offline) {
      void socket.close({ code: 1006 })
      return
    }
    const pair = { page: socket, server: socket.connectToServer() }
    sockets.add(pair)
    socket.onClose(() => {
      sockets.delete(pair)
      void pair.server.close()
    })
  })
  return {
    async cut() {
      offline = true
      await page.context().setOffline(true)
      // Both ends: otherwise the server would think that the person is still there.
      await Promise.all([...sockets].flatMap((pair) => [pair.page.close({ code: 1006 }), pair.server.close()]))
      sockets.clear()
    },
    async restore() {
      offline = false
      await page.context().setOffline(false)
    },
  }
}

/** Starts a new paragraph at the end of the document. */
export async function newBlockAtEnd(page: Page): Promise<void> {
  const trailing = editorOf(page).locator('.bn-trailing-block')
  if (await trailing.count()) await trailing.click()
  else {
    await caretAtEnd(page, (await editorOf(page).locator('.bn-block-content').count()) - 1)
    await page.keyboard.press('Enter')
  }
}

/** Inserts a block through the slash menu, at the end of the document. */
export async function insertWithSlash(page: Page, query: string, option: string | RegExp = query): Promise<void> {
  await newBlockAtEnd(page)
  await page.keyboard.type(`/${query}`)
  const item = page.getByRole('option', { name: option }).first()
  await expect(item).toBeVisible()
  await item.click()
}

export const blockOfType = (page: Page, type: string): Locator =>
  editorOf(page).locator(`.bn-block-content[data-content-type="${type}"]`)

export async function reloadEditor(page: Page): Promise<void> {
  await expect(saveState(page)).toHaveAttribute('data-state', 'saved', { timeout: 20_000 })
  await page.reload()
  await expect(page.locator('[data-testid="page-editor"][data-synced="true"]')).toBeVisible()
}
