import type { Page } from '@playwright/test'
import { expect, type SignedIn, signIn, test, treeItem, unique } from '../../support/fixtures.ts'
import { holdRequests } from '../../support/requests.ts'
import {
  blockTexts,
  caretAtEnd,
  cuttableConnection,
  editorOf,
  openPage,
  picture,
  saveState,
  sharedPage,
} from './editor.ts'

/**
 * What somebody typed and the server does not have yet, when they go to another page, when their access changes, and
 * when their session ends: it is sent later, or it stays on the screen and can be copied. Never lost without notice.
 */

const banner = (page: Page, fate: string) => page.locator(`[data-testid="unsent-banner"][data-fate="${fate}"]`)
const firstBlock = (page: Page) => expect.poll(async () => (await blockTexts(page))[0], { timeout: 20_000 })
const grant = (who: SignedIn, role: string) => ({ subject: { kind: 'user', id: who.userId }, role })

/** Opens a page, cuts the connection and types. */
async function typeOffline(who: SignedIn, pageId: string) {
  const network = await cuttableConnection(who.page)
  const page = await openPage(who, pageId)
  await network.cut()
  await expect(saveState(page)).toHaveAttribute('data-state', 'offline', { timeout: 20_000 })
  await caretAtEnd(page, 0)
  await page.keyboard.type(' typed offline')
  await expect(editorOf(page)).toContainText('typed offline')
  return { page, network }
}

/** The last text that a page put on the clipboard. */
async function watchClipboard(page: Page): Promise<() => Promise<string>> {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => void Object.assign(window, { copied: text }) },
    })
  })
  return () => page.evaluate(() => (window as unknown as { copied?: string }).copied ?? '')
}

/** Ada changes what Ben may do while he writes offline; then his connection comes back. */
async function changeAccess(ada: SignedIn, ben: SignedIn, role: 'view' | null) {
  const copied = await watchClipboard(ben.page)
  const { spaceId, pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], unique('Access'), 'Line')
  const other = await ada.api.createSpace(unique('Other'), [grant(ben, 'edit')])
  const { title: elsewhere } = await ada.api.createPage(other.id, unique('Elsewhere'))
  const { page, network } = await typeOffline(ben, pageId)
  const setRole = (next: string | null) =>
    ada.api.call('PUT', `/spaces/${spaceId}/grants`, {
      grants: [grant(ada, 'full'), ...(next ? [grant(ben, next)] : [])],
    })
  await setRole(role)
  await network.restore()
  return { page, pageId, elsewhere, copied, setRole }
}

test('another page is opened while offline: the text is sent from the background', async ({ as }) => {
  test.setTimeout(90_000)
  const [ada, ben] = [await as('Ada Admin'), await as('Ben Editor')]
  const { spaceId, pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Leaving', 'Line')
  const elsewhere = unique('Elsewhere')
  await ada.api.createPage(spaceId, elsewhere)
  const { page, network } = await typeOffline(ada, pageId)
  await treeItem(page, elsewhere).click()
  await expect(page).not.toHaveURL(new RegExp(pageId))
  await expect(page.getByTestId('leave-stay')).toHaveCount(0)
  await expect(banner(page, 'sending')).toContainText('Leaving')

  await network.restore()
  await expect(banner(page, 'sending')).toHaveCount(0, { timeout: 30_000 })
  await openPage(ben, pageId)
  await firstBlock(ben.page).toBe('Line typed offline')
})

test('coming back while still offline goes on with the same text', async ({ as }) => {
  test.setTimeout(90_000)
  const ada = await as('Ada Admin')
  const { spaceId, pageId } = await sharedPage(ada, [], 'Coming back', 'Line')
  const elsewhere = unique('Elsewhere')
  await ada.api.createPage(spaceId, elsewhere)
  const { page, network } = await typeOffline(ada, pageId)
  await treeItem(page, elsewhere).click()
  await banner(page, 'sending').getByRole('link', { name: 'Coming back' }).click()
  await firstBlock(page).toBe('Line typed offline')
  await expect(banner(page, 'sending')).toHaveCount(0)
  await caretAtEnd(page, 0)
  await page.keyboard.type(', and more')
  await network.restore()
  await expect(saveState(page)).toHaveAttribute('data-state', 'saved', { timeout: 30_000 })
  await openPage(ada, pageId)
  await firstBlock(page).toBe('Line typed offline, and more')
})

for (const [what, role] of [
  ['access is withdrawn', null],
  ['the role is lowered to reading', 'view'],
] as const)
  test(`${what} while offline: the text stays, can be copied, and leaving asks`, async ({ as }) => {
    test.setTimeout(120_000)
    const [ada, ben] = [await as('Ada Admin'), await as('Ben Editor')]
    const { page, pageId, elsewhere, copied } = await changeAccess(ada, ben, role)
    const copy = page.getByTestId('copy-unsaved')
    await expect(copy).toBeVisible({ timeout: 30_000 })
    await expect(saveState(page)).toHaveAttribute('data-state', 'notSaved')
    await expect(editorOf(page)).toHaveAttribute('contenteditable', 'false')
    await firstBlock(page).toBe('Line typed offline')

    const stay = page.getByTestId('leave-stay')
    await treeItem(page, elsewhere).click()
    await stay.click()
    await expect(stay).toHaveCount(0)
    await firstBlock(page).toBe('Line typed offline')

    await copy.click()
    expect((await copied()).trim()).toMatch(/Line typed offline$/)
    await firstBlock(page).toBe('Line typed offline')
    // The text is safe now.
    await treeItem(page, elsewhere).click()
    await expect(page).not.toHaveURL(new RegExp(pageId))
    await expect(stay).toHaveCount(0)
  })

test('access is withdrawn after the page was left: the text can still be copied', async ({ as }) => {
  test.setTimeout(120_000)
  const [ada, ben] = [await as('Ada Admin'), await as('Ben Editor')]
  const copied = await watchClipboard(ben.page)
  const { spaceId, pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Left behind', 'Line')
  const other = await ada.api.createSpace(unique('Other'), [grant(ben, 'edit')])
  const { title: elsewhere } = await ada.api.createPage(other.id, unique('Elsewhere'))
  const { page, network } = await typeOffline(ben, pageId)
  await treeItem(page, elsewhere).click()
  await expect(banner(page, 'sending')).toBeVisible()
  await ada.api.call('PUT', `/spaces/${spaceId}/grants`, { grants: [grant(ada, 'full')] })
  await network.restore()
  const refused = banner(page, 'refused')
  await expect(refused).toContainText('Left behind', { timeout: 30_000 })
  await refused.getByTestId('copy-unsent').click()
  await expect(refused).toHaveCount(0)
  expect((await copied()).trim()).toMatch(/Line typed offline$/)
})

test('a role that is lowered right after typing: what the server has is not called unsaved', async ({ as }) => {
  const [ada, ben] = [await as('Ada Admin'), await as('Ben Editor')]
  const { spaceId, pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Lowered', 'Line')
  const page = await openPage(ben, pageId)
  const other = await openPage(ada, pageId)
  await caretAtEnd(page, 0)
  await page.keyboard.type(' typed online')
  // The server has it, and stores it a moment later.
  await firstBlock(other).toBe('Line typed online')
  await ada.api.call('PUT', `/spaces/${spaceId}/grants`, { grants: [grant(ada, 'full'), grant(ben, 'view')] })
  await expect(saveState(page)).toHaveAttribute('data-state', 'readOnly', { timeout: 20_000 })
  await expect(page.getByTestId('copy-unsaved')).toHaveCount(0)
})

test('access that comes back sends what was typed', async ({ as }) => {
  test.setTimeout(120_000)
  const [ada, ben] = [await as('Ada Admin'), await as('Ben Editor')]
  const { page, pageId, setRole } = await changeAccess(ada, ben, 'view')
  await expect(page.getByTestId('copy-unsaved')).toBeVisible({ timeout: 30_000 })
  await setRole('edit')
  await expect(saveState(page)).toHaveAttribute('data-state', 'saved', { timeout: 30_000 })
  await expect(page.getByTestId('copy-unsaved')).toHaveCount(0)
  await openPage(ada, pageId)
  await firstBlock(ada.page).toBe('Line typed offline')
})

test('the session ends while offline: the text stays, and is sent after signing in again', async ({ as }) => {
  test.setTimeout(150_000)
  const [ada, ben] = [await as('Ada Admin'), await as('Ben Editor')]
  const copied = await watchClipboard(ben.page)
  const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Signed out', 'Line')
  const { page, network } = await typeOffline(ben, pageId)
  // Only this session, as in another tab: other tests run as the same person at the same time.
  await ben.api.call('POST', '/auth/logout')
  await network.restore()
  await expect(page.getByTestId('session-ended')).toBeVisible({ timeout: 45_000 })
  await expect(page).toHaveURL(new RegExp(pageId))
  const copy = page.getByTestId('copy-unsaved')
  await expect(copy).toBeVisible({ timeout: 30_000 })
  await firstBlock(page).toBe('Line typed offline')
  await copy.click()
  expect((await copied()).trim()).toMatch(/Line typed offline$/)

  const tab = await ben.context.newPage()
  await signIn(tab, 'Ben Editor')
  await tab.close()
  // Coming back to the first tab.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByTestId('session-ended')).toHaveCount(0)
  await expect(saveState(page)).toHaveAttribute('data-state', 'saved', { timeout: 30_000 })
  await openPage(ada, pageId)
  await firstBlock(ada.page).toBe('Line typed offline')
})

test('signing out asks when something is not sent', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Signing out', 'Line')
  const { page } = await typeOffline(ada, pageId)
  await page.getByTestId('account-menu').click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  const dialog = page.getByRole('dialog').filter({ hasText: 'Sign out with unsent changes?' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await firstBlock(page).toBe('Line typed offline')
})

test('a picture still arrives when the page is left while it uploads', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { spaceId, pageId } = await sharedPage(ada, [], 'Upload', 'Line')
  const elsewhere = unique('Elsewhere')
  await ada.api.createPage(spaceId, elsewhere)
  const page = await openPage(ada, pageId)
  const upload = await holdRequests(page, '**/files', 'POST')
  await caretAtEnd(page, 0)
  await page.keyboard.press('Enter')
  await page.keyboard.type('/image')
  await page.getByRole('option', { name: /image/i }).first().click()
  await page
    .locator('input[type="file"]')
    .last()
    .setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: picture })
  await expect(page.getByTestId('upload-progress')).toBeVisible()
  await treeItem(page, elsewhere).click()
  await expect(banner(page, 'sending')).toContainText('Upload')
  upload.release()
  await expect(banner(page, 'sending')).toHaveCount(0, { timeout: 20_000 })
  await openPage(ada, pageId)
  await expect(page.locator('[data-testid="image-block"] img')).toHaveCount(1)
})
