import type { Page } from '@playwright/test'
import { expect, test, treeItem, unique } from '../../support/fixtures.ts'
import { blockTexts, editorOf, openPage, sharedPage } from './editor.ts'

/** Half-written comments stay until they are sent or thrown away on purpose. */

const TEXT = 'The plan is ready for review\n\nAnother paragraph'

/** Starts a comment on the first word of the text. */
async function startComment(page: Page, text: string) {
  await editorOf(page)
    .getByText('The plan is ready')
    .dblclick({ position: { x: 20, y: 8 } })
  await page.keyboard.press('Control+Alt+m')
  await page.getByTestId('comment-composer-input').fill(text)
}

/**
 * Types at the start of the first block. For 20 ms after the editor got the focus it puts its own caret back once, so
 * the caret has to be at the start still a moment after the key.
 */
async function typeAtStart(page: Page, text: string) {
  await editorOf(page).locator('.bn-block-content').first().click()
  await expect(async () => {
    await page.keyboard.press('Home')
    await page.waitForTimeout(50)
    expect(await page.evaluate(() => getSelection()?.anchorOffset)).toBe(0)
  }).toPass()
  await page.keyboard.type(text)
}

test('a new comment survives a click beside it, another page and changes of others', async ({ as }) => {
  // Without room beside the text, so the comment is in a popover.
  const ada = await as('Ada Admin', { viewport: { width: 1100, height: 800 } })
  const ben = await as('Ben Editor')
  const { spaceId, pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Drafts', TEXT)
  const elsewhere = unique('Elsewhere')
  await ada.api.createPage(spaceId, elsewhere)
  const page = await openPage(ada, pageId)
  const field = page.getByTestId('comment-composer-input')
  const quote = page.getByTestId('comment-draft').locator('.tp-thread-quote')
  await startComment(page, 'A long comment')
  const word = await quote.innerText()
  await page.mouse.click(800, 600)
  await page.waitForTimeout(500)
  await expect(field).toHaveValue('A long comment')

  await treeItem(page, elsewhere).click()
  const hint = page.locator('[data-testid="unsent-banner"][data-fate="kept"]')
  await expect(hint).toContainText('Drafts')
  await openPage(ben, pageId)
  await typeAtStart(ben.page, 'By Ben: ')
  await hint.getByRole('link', { name: 'Drafts' }).click()
  await expect(field).toHaveValue('A long comment')
  await expect(quote).toHaveText(word)

  // While the field is open, others go on changing the text before the word.
  await typeAtStart(ben.page, 'Today. ')
  await expect.poll(async () => (await blockTexts(page))[0]).toMatch(/Today\. .*By Ben: The plan/)
  await page.getByTestId('comment-composer-submit').click()
  await expect(editorOf(page).locator('span.bn-thread-mark').first()).toHaveText(word)
  await expect(hint).toHaveCount(0)
})

test('the field of a new comment stays when others push its passage out of the window', async ({ as }) => {
  // Without room beside the text, so the comment is in a popover.
  const ada = await as('Ada Admin', { viewport: { width: 1100, height: 800 } })
  const ben = await as('Ben Editor')
  const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Pushed', `Above\n\n${TEXT}`)
  const page = await openPage(ada, pageId)
  const passage = editorOf(page).getByText('The plan is ready')
  await startComment(page, 'A long')
  await openPage(ben, pageId)
  await editorOf(ben.page).getByText('Above').click()
  await ben.page.keyboard.press('End')
  for (let line = 0; line < 40; line++) await ben.page.keyboard.press('Enter')
  await expect(passage).not.toBeInViewport()
  await page.keyboard.type(' comment')
  const field = page.getByTestId('comment-composer-input')
  await expect(field).toHaveValue('A long comment')
  await expect(page.getByTestId('comment-composer-submit')).toBeInViewport({ ratio: 1 })

  await page.getByTestId('comment-composer-submit').click()
  await expect(editorOf(page).locator('span.bn-thread-mark')).toHaveCount(1)
})

test('"Cancel" throws a new comment away', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Cancelled', TEXT)
  const page = await openPage(ada, pageId)
  await startComment(page, 'Never mind')
  await page.getByTestId('comment-composer-cancel').click()
  await expect(page.getByTestId('comment-composer-input')).toHaveCount(0)
  await startComment(page, 'Another one')
  await expect(page.getByTestId('comment-composer-input')).toHaveValue('Another one')
})

test('a reply survives a click into the text, and somebody else resolving or deleting the thread', async ({ as }) => {
  const ada = await as('Ada Admin', { viewport: { width: 1800, height: 900 } })
  const ben = await as('Ben Editor')
  const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'full' }], 'Replies', TEXT)
  const page = await openPage(ada, pageId)
  await startComment(page, 'First')
  await page.getByTestId('comment-composer-submit').click()
  const reply = page.getByTestId('comment-reply-input')
  await reply.fill('A long answer')
  await editorOf(page).getByText('Another paragraph').click()
  await expect(reply).toHaveCount(0)
  await expect(page.getByTestId('comment-unfinished')).toBeVisible()
  await editorOf(page).locator('span.bn-thread-mark').first().click()
  await expect(reply).toHaveValue('A long answer')

  const threads = async () =>
    ada.api.call<{ id: string; resolvedAt: string | null; comments: { id: string }[] }[]>(
      'GET',
      `/pages/${pageId}/threads`,
    )
  await openPage(ben, pageId)
  await ben.page.getByTestId('open-comments').click()
  await ben.page.getByTestId('comment-resolve').first().click()
  await expect.poll(async () => (await threads())[0]?.resolvedAt).not.toBeNull()
  // The news reaches Ada's window; what she writes stays, in a thread that now says "resolved".
  await page.waitForTimeout(1500)
  await expect(reply).toHaveValue('A long answer')

  const { comments } = (await threads())[0]!
  await ada.api.call('DELETE', `/comments/${comments[0]!.id}`)
  // The thread is gone, so the text is in the field for the whole page.
  const field = page.locator('.tp-comments-panel').getByTestId('comment-composer-input')
  await expect(field).toHaveValue('A long answer')
})
