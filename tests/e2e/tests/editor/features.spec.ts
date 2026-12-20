import type { Page } from '@playwright/test'
import { addressOf, expect, test } from '../../support/fixtures.ts'
import {
  blockTexts,
  caretAtEnd,
  converged,
  editorOf,
  newBlockAtEnd,
  openPage,
  saveState,
  sharedPage,
} from './editor.ts'

/** Picks an entry of an open suggestion menu. */
async function pick(page: Page, name: string | RegExp): Promise<void> {
  const option = page.getByRole('option', { name }).first()
  await expect(option).toBeVisible({ timeout: 10_000 })
  await option.click()
}

test('page, person and date mentions are inserted and survive a reload', async ({ as }) => {
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const { spaceId, pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Mentions', 'Intro')
  const target = await ada.api.createPage(spaceId, 'Quarterly targets')
  const page = await openPage(ada, pageId)

  await newBlockAtEnd(page)
  await page.keyboard.type('See [[Quarterly')
  await pick(page, /Quarterly targets/)
  await expect(page.getByTestId('page-mention')).toContainText('Quarterly targets')

  await page.keyboard.type('ask @Ben')
  await pick(page, 'Ben Editor')
  await expect(page.getByTestId('user-mention')).toContainText('Ben Editor')

  await page.keyboard.type('by @2027-03-15')
  await pick(page, /2027/)
  await expect(page.getByTestId('date-mention')).toContainText('2027')

  await expect(saveState(page)).toHaveAttribute('data-state', 'saved', { timeout: 20_000 })
  const b = await openPage(ben, pageId)
  await expect(b.getByTestId('page-mention')).toContainText('Quarterly targets')
  await expect(b.getByTestId('user-mention')).toContainText('Ben Editor')
  await expect(b.getByTestId('date-mention')).toContainText('2027')
  await b.getByTestId('page-mention').click()
  await expect(b).toHaveURL(addressOf(target.id))
})

test('a version is restored while another person keeps typing', async ({ as }) => {
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Versions', 'Original text')
  const version = await ada.api.call<{ id: string }>('POST', `/pages/${pageId}/versions`, { name: 'Before' })

  const a = await openPage(ada, pageId)
  const b = await openPage(ben, pageId)
  await caretAtEnd(a, 0)
  await a.keyboard.type(' that was changed later')
  await converged(a, b)

  await newBlockAtEnd(b)
  const typing = b.keyboard.type('Ben keeps typing while the old version comes back', { delay: 60 })
  await a.getByTestId('open-versions').click()
  await a.getByTestId(`version-menu-${version.id}`).click()
  await a.getByTestId('version-restore').click()
  await a.getByTestId('version-restore-confirm').click()
  await typing

  // While the history is open, Ada sees a preview; closing it shows the live page again.
  await a.getByTestId('versions-close').click()
  // The restore takes back Ada's later change. Keys Ben presses meanwhile go where his caret ends up.
  await expect
    .poll(async () => (await blockTexts(a)).some((text) => text.includes('changed later')), { timeout: 15_000 })
    .toBe(false)
  await newBlockAtEnd(b)
  await b.keyboard.type('After the restore')
  const blocks = await converged(a, b)
  expect(blocks[0]?.startsWith('Original text')).toBe(true)
  expect(blocks.some((text) => text.includes('changed later'))).toBe(false)
  expect(blocks).toContain('After the restore')
})

test('blocks move to another page from the block menu', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { spaceId, pageId } = await sharedPage(ada, [], 'Source page', 'Stays here\n\nMoves away')
  const target = await ada.api.createPage(spaceId, 'Destination page')
  const page = await openPage(ada, pageId)

  await editorOf(page).getByText('Moves away').hover()
  await page.locator('.bn-side-menu [draggable="true"]').click()
  await page.getByTestId('block-move').click()
  await page.getByTestId('move-blocks-search').fill('Destination')
  const option = page.getByTestId('move-blocks-target').filter({ hasText: 'Destination page' })
  await expect(option).toBeVisible({ timeout: 10_000 })
  await option.click()

  await expect.poll(async () => (await blockTexts(page)).includes('Moves away')).toBe(false)
  expect(await blockTexts(page)).toContain('Stays here')
  await openPage(ada, target.id)
  await expect(editorOf(page).getByText('Moves away')).toBeVisible()
})

/** Typing delay in ms per key (key down to the next frame after the change), sorted, for text typed into a block. */
async function measureTyping(page: Page, blockText: string): Promise<number[]> {
  const block = editorOf(page).getByText(blockText, { exact: false })
  await block.scrollIntoViewIfNeeded()
  await block.click()
  await page.keyboard.press('End')
  await page.evaluate(() => {
    const root = document.querySelector('[data-testid="editor-content"]')!
    const delays: number[] = []
    Object.assign(window, { __typingDelays: delays })
    let start = 0
    root.addEventListener('keydown', () => (start = performance.now()), true)
    new MutationObserver(() => {
      if (!start) return
      const began = start
      start = 0
      requestAnimationFrame(() => delays.push(performance.now() - began))
    }).observe(root, { subtree: true, characterData: true, childList: true })
  })
  for (const char of ' typing on a page'.repeat(3)) {
    await page.keyboard.type(char)
    await page.waitForTimeout(40)
  }
  await expect(editorOf(page).getByText('typing on a page typing on a page', { exact: false })).toBeVisible()
  return page.evaluate(() =>
    ((window as unknown as { __typingDelays: number[] }).__typingDelays ?? []).slice().sort((x, y) => x - y),
  )
}

const percentile = (sorted: number[], share: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!

test('typing stays quick on a page with 3,000 blocks', async ({ as }) => {
  test.setTimeout(180_000)
  const ada = await as('Ada Admin')
  const paragraph = (i: number) => `Paragraph ${i}: the quick brown fox jumps over the lazy dog, again and again.`
  const lines: string[] = []
  for (let i = 0; i < 3000; i++) {
    if (i % 50 === 0) lines.push(`## Section ${i / 50 + 1}`)
    else if (i % 7 === 0) lines.push(`- List item number ${i} with some words in it`)
    else lines.push(paragraph(i))
  }
  const short = await sharedPage(ada, [], 'Short page', [1, 2, 3, 4, 5].map(paragraph).join('\n\n'))
  const long = await sharedPage(ada, [], 'Long page', lines.join('\n\n'))

  // The same typing on a short page first: the test machine may be busy, so the long page is judged against it.
  let page = await openPage(ada, short.pageId)
  const base = await measureTyping(page, 'Paragraph 3:')
  page = await openPage(ada, long.pageId)
  await expect
    .poll(() => editorOf(page).locator('.bn-block-content').count(), { timeout: 60_000 })
    .toBeGreaterThanOrEqual(3000)
  const delays = await measureTyping(page, 'Paragraph 1501:')

  expect(delays.length).toBeGreaterThan(40)
  const report = `3,000 blocks: median ${percentile(delays, 0.5).toFixed(1)} ms, p95 ${percentile(delays, 0.95).toFixed(1)} ms; 5 blocks: median ${percentile(base, 0.5).toFixed(1)} ms`
  test.info().annotations.push({ type: 'typing delay', description: report })
  console.log(`typing delay ${report}`)
  // Usually about 15 ms. The values swing with the load of the test machine, so the limit is generous; the test in
  // `long-pages.spec.ts` counts the work instead.
  expect(percentile(delays, 0.5)).toBeLessThan(150)
})

test('the editor entries sit in the one "more" menu of the page', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'One menu', 'Find this word and this word')
  const page = await openPage(ada, pageId)
  await expect(page.getByTestId('editor-more')).toHaveCount(0)
  await page.getByTestId('page-more').click()
  await expect(page.getByTestId('copy-markdown')).toBeVisible()
  await page.getByTestId('open-find').click()
  await page.getByTestId('find-input').fill('word')
  await expect(page.getByTestId('find-count')).toContainText('2')
})

test('a formula in a line: others push it away, a click beside it keeps it, Escape does not', async ({ as }) => {
  const ada = await as('Ada Admin', { viewport: { width: 1100, height: 800 } })
  const ben = await as('Ben Editor')
  const markdown = 'Above\n\nThe sum $a+b$ is here\n\nBelow'
  const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Formula', markdown)
  const page = await openPage(ada, pageId)
  const formula = page.getByTestId('inline-math')
  const field = page.getByTestId('inline-math-input')
  await formula.click()
  await expect(field).toBeFocused()
  await page.keyboard.press('End')
  await page.keyboard.type('+c')
  await openPage(ben, pageId)
  await caretAtEnd(ben.page, 0)
  for (let line = 0; line < 40; line++) await ben.page.keyboard.press('Enter')
  await expect(formula).not.toBeInViewport()
  await page.keyboard.type('+d')
  await expect(field).toHaveValue('a+b+c+d')
  await expect(field).toBeInViewport({ ratio: 1 })
  await page.mouse.click(900, 300)
  await expect(field).toHaveCount(0)
  await expect(ben.page.getByTestId('inline-math')).toContainText('a+b+c+d')

  await formula.click()
  await field.fill('nothing')
  await field.press('Escape')
  await expect(field).toHaveCount(0)
  await expect(formula).toContainText('a+b+c+d')
})
