import type { Page } from '@playwright/test'
import { addressOf, expect, reloadApp, showSpace, test, treeItem, unique } from '../support/fixtures.ts'
import { createDatabase, openDatabase } from './databases/support.ts'
import { editorOf, openPage } from './editor/editor.ts'

/** The title as addresses have it. */
const inAddress = (title: string) => title.toLowerCase().replaceAll(' ', '-')

/** The last text that a page put on the clipboard. */
async function watchClipboard(page: Page): Promise<() => Promise<string>> {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => void Object.assign(window, { copied: text }) },
    })
  })
  return () => page.evaluate(() => (window as unknown as { copied?: string }).copied ?? '')
}

test('the address shows the title, follows a new title, and every older address still opens the page', async ({
  as,
}) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Addresses'))
  const first = unique('Onboarding guide')
  const { id } = await ada.api.createPage(space.id, first, { markdown: 'First steps for newcomers.' })
  const { page } = ada

  // A link with the id alone: the page opens, and the address gets the title.
  await page.goto(`/s/${space.id}`)
  await page.goto(`/p/${id}`)
  await expect(page).toHaveURL(new RegExp(`/p/${inAddress(first)}-${id}$`))
  await expect(editorOf(page)).toContainText('First steps for newcomers.')
  // The address was put right in place: Back leads to where the person came from, not to the same page once more.
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(`/s/${space.id}$`))
  await page.goForward()
  await expect(page).toHaveURL(new RegExp(`/p/${inAddress(first)}-${id}$`))
  await expect(page.locator('[data-testid="page-editor"][data-synced="true"]')).toBeVisible()

  // A new title, typed without a break. The address follows; the page is not loaded again and typing is not disturbed.
  await page.evaluate(() => Object.assign(window, { sameLoad: true }))
  const second = unique('Welcome to the team')
  const title = page.getByTestId('page-title')
  await title.click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.type(second, { delay: 30 })
  await expect(page).toHaveURL(new RegExp(`/p/${inAddress(second)}-${id}$`))
  await page.keyboard.type(' today', { delay: 30 })
  await expect(title).toBeFocused()
  await expect(title).toHaveValue(`${second} today`)
  await expect(page).toHaveURL(new RegExp(`/p/${inAddress(second)}-today-${id}$`))
  expect(await page.evaluate(() => (window as unknown as { sameLoad?: boolean }).sameLoad)).toBe(true)
  await expect(editorOf(page)).toContainText('First steps for newcomers.')
  await expect
    .poll(async () => (await ada.api.call<{ title: string }>('GET', `/pages/${id}`)).title)
    .toBe(`${second} today`)

  // Older addresses, an address with the title of something else, and one without dashes in the id: all the same page.
  const now = new RegExp(`/p/${inAddress(second)}-today-${id}(#.*)?$`)
  for (const older of [
    `/p/${inAddress(first)}-${id}`,
    `/p/something-else-entirely-${id}`,
    `/p/${id}#no-such-block`,
    `/p/${inAddress(first)}-${id.replaceAll('-', '')}`,
  ]) {
    await page.goto(older)
    await expect(page, older).toHaveURL(now)
    await expect(page.getByTestId('page-view')).toHaveAttribute('data-page-id', id)
    await expect(title).toHaveValue(`${second} today`)
  }

  // Loading the address again shows the same page.
  await reloadApp(page)
  await expect(page).toHaveURL(now)
  await expect(editorOf(page)).toContainText('First steps for newcomers.')
})

test('links inside the app and copied links carry the title', async ({ as }) => {
  const ada = await as('Ada Admin')
  const copied = await watchClipboard(ada.page)
  const space = await ada.api.createSpace(unique('Links'))
  const name = unique('Release plan')
  const target = await ada.api.createPage(space.id, name, { markdown: 'What ships when.' })
  // A link that somebody wrote down while the page had another title.
  const from = await ada.api.createPage(space.id, unique('Notes'), {
    markdown: `See [the plan](/p/the-title-of-last-year-${target.id}) for dates.`,
  })
  const { page } = ada
  const { origin } = new URL(page.url())
  const address = `/p/${inAddress(name)}-${target.id}`

  // The old link leads to the page, and the address shows its title of today.
  await openPage(ada, from.id)
  // In a page that can be edited, a plain click puts the cursor into the link; with Ctrl or Cmd it opens.
  await editorOf(page)
    .getByText('the plan')
    .click({ modifiers: ['ControlOrMeta'] })
  await expect(page).toHaveURL(new RegExp(`${address}$`))
  await expect(editorOf(page)).toContainText('What ships when.')

  // The tree opens the page under its title at once.
  await showSpace(page, space.id)
  await treeItem(page, from.title).click()
  await expect(page).toHaveURL(addressOf(from.id))
  await treeItem(page, name).click()
  await expect(page).toHaveURL(new RegExp(`${address}$`))

  // "Copy link" gives the address with the title, for the page and for one of its blocks.
  await treeItem(page, name).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy link', exact: true }).click()
  await expect.poll(copied).toBe(`${origin}${address}`)
  await editorOf(page).getByText('What ships when.').hover()
  await page.locator('.bn-side-menu [draggable="true"]').click()
  await page.getByTestId('block-copy-link').click()
  await expect.poll(copied).toMatch(new RegExp(`^${origin}${address}#[\\w-]+$`))

  // The copied link to the block opens the page at that block.
  await page.goto(await copied())
  await expect(page.getByTestId('page-view')).toHaveAttribute('data-page-id', target.id)
  await expect(page.locator('.tp-block-highlight')).toContainText('What ships when.')
})

test('a database keeps its view in the address, and a page without a usable title has the id alone', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Kinds'))
  const name = unique('Open tasks')
  const db = await createDatabase(ada, space.id, name)
  const { page } = ada
  await openDatabase(page, db, db.views[0]!.id)
  await expect(page).toHaveURL(new RegExp(`/p/${inAddress(name)}-${db.id}\\?view=${db.views[0]!.id}$`))

  // No title, and a title in a script the address does not show: both open under the id alone.
  const untitled = await ada.api.createPage(space.id, '')
  await openPage(ada, untitled.id)
  await page.waitForTimeout(600)
  await expect(page).toHaveURL(new RegExp(`/p/${untitled.id}$`))
  const other = await ada.api.createPage(space.id, '設計メモ', { markdown: 'Design notes.' })
  await page.goto(`/p/an-english-title-${other.id}`)
  await expect(page).toHaveURL(new RegExp(`/p/${other.id}$`))
  await expect(page.getByTestId('page-title')).toHaveValue('設計メモ')
  await expect(editorOf(page)).toContainText('Design notes.')
})

test('somebody without access learns nothing new from the address', async ({ as }) => {
  const ada = await as('Ada Admin')
  const dan = await as('Dan Outsider')
  const space = await ada.api.createSpace(unique('Hidden'))
  const { id } = await ada.api.createPage(space.id, unique('Salary review'))
  // Dan has a link that names an older title. The page stays closed, and the address keeps what his link said.
  await dan.page.goto(`/p/team-lunch-${id}`)
  await expect(dan.page.getByTestId('page-view')).toHaveCount(0)
  await expect(dan.page.getByRole('heading')).toBeVisible()
  await dan.page.waitForTimeout(600)
  await expect(dan.page).toHaveURL(new RegExp(`/p/team-lunch-${id}$`))
  expect(await dan.page.content()).not.toContain('Salary review')
})
