import { expect, type SignedIn, test, treeItem, unique } from '../../support/fixtures.ts'
import { holdRequests } from '../../support/requests.ts'
import { cuttableConnection, openPage, saveState, sharedPage } from './editor.ts'

/** What is typed into the title of a page reaches the server, in the order in which it was typed. */

const titleOf = async (who: SignedIn, id: string) =>
  (await who.api.call<{ title: string }>('GET', `/pages/${id}`)).title

async function typeTitle({ page }: SignedIn, text: string) {
  await page.getByTestId('page-title').click()
  await page.keyboard.press('End')
  await page.keyboard.type(text)
}

test('a title typed right before a reload makes the browser ask', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Old', 'Line')
  const page = await openPage(ada, pageId)
  const dialogs: string[] = []
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.type())
    void dialog.accept()
  })
  // The answer of the server would end the question.
  await holdRequests(page, '**/api/v1/pages/*', 'PATCH')
  await typeTitle(ada, ' and new')
  await expect(saveState(page)).toHaveAttribute('data-state', 'saving')
  await page.reload()
  expect(dialogs).toEqual(['beforeunload'])
})

test('a title typed while offline stays in its field and is sent later, also from another page', async ({ as }) => {
  test.setTimeout(90_000)
  const ada = await as('Ada Admin')
  const { spaceId, pageId } = await sharedPage(ada, [], 'Old', 'Line')
  const elsewhere = unique('Elsewhere')
  await ada.api.createPage(spaceId, elsewhere)
  const network = await cuttableConnection(ada.page)
  const page = await openPage(ada, pageId)
  await network.cut()
  await expect(saveState(page)).toHaveAttribute('data-state', 'offline', { timeout: 20_000 })
  await typeTitle(ada, ' typed offline')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('title-not-saved')).toBeVisible()
  await expect(page.getByTestId('page-title')).toHaveValue('Old typed offline')
  await treeItem(page, elsewhere).click()
  await expect(page.locator('[data-testid="unsent-banner"][data-fate="sending"]')).toBeVisible()
  await network.restore()
  await expect.poll(() => titleOf(ada, pageId), { timeout: 30_000 }).toBe('Old typed offline')
  await expect(page.getByTestId('unsent-banner')).toHaveCount(0)
})

test('a slow older title does not replace a newer one, and nothing is called saved before', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'T', 'Line')
  const page = await openPage(ada, pageId)
  const first = await holdRequests(page, '**/api/v1/pages/*', 'PATCH')
  await typeTitle(ada, ' first')
  await first.arrived()
  await page.keyboard.type(' second')
  // Longer than the pause after which a title is sent.
  await page.waitForTimeout(1000)
  await expect(saveState(page)).toHaveAttribute('data-state', 'saving')
  expect(await titleOf(ada, pageId)).toBe('T')
  expect(first.count(), 'the newer title waits for the older one').toBe(1)
  first.release()
  await expect(saveState(page)).toHaveAttribute('data-state', 'saved')
  expect(await titleOf(ada, pageId)).toBe('T first second')
})
