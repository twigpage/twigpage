import { expect, test } from '../../support/fixtures.ts'
import { barriers } from '../../support/screen-checks.ts'
import { fullPage } from './all-blocks.ts'
import { blockOfType, blockTexts, caretAtEnd, editorOf, mod, openPage, sharedPage } from './editor.ts'

/** The editor without a mouse, and what it says to a screen reader. */

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }

test('a page with every kind of block has no barriers, for writers and readers, on a desk and a phone', async ({
  as,
}) => {
  test.setTimeout(180_000)
  const ada = await as('Ada Admin')
  const cleo = await as('Cleo Reader')
  const cleoPhone = await as('Cleo Reader', PHONE)
  const { spaceId, pageId, lastWords } = await fullPage(ada, 'No barriers', 10)
  await ada.api.call('PUT', `/spaces/${spaceId}/grants`, {
    grants: [
      { subject: { kind: 'user', id: ada.userId }, role: 'full' },
      { subject: { kind: 'user', id: cleo.userId }, role: 'view' },
    ],
  })
  for (const person of [ada, cleo, cleoPhone]) {
    const page = await openPage(person, pageId)
    // Blocks are drawn when they come near the window; go through the page once.
    for (const heading of await editorOf(page).locator('[data-content-type="heading"]').all())
      await heading.scrollIntoViewIfNeeded()
    await expect(page.getByText(lastWords)).toBeVisible()
    expect(await barriers(page)).toEqual([])
  }
})

test('tasks and toggles work with keys and say their names', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(
    ada,
    [],
    'Keys',
    '- [ ] Water the plants\n- [ ] Feed the fish\n\n:::toggle[More]\nHidden words\n:::',
  )
  const page = await openPage(ada, pageId)
  const plants = editorOf(page).getByRole('checkbox', { name: 'Water the plants' })
  // On the box itself: it keeps the focus, so the next key works as well.
  await plants.focus()
  await page.keyboard.press('Space')
  await expect(plants).toBeChecked()
  await expect(plants).toBeFocused()
  await page.keyboard.press('Space')
  await expect(plants).not.toBeChecked()
  await expect(plants).toBeFocused()

  // From the text, without leaving it.
  await caretAtEnd(page, 1)
  await page.keyboard.press(`${mod}+Enter`)
  await expect(editorOf(page).getByRole('checkbox', { name: 'Feed the fish' })).toBeChecked()
  await page.keyboard.type(' twice')
  expect((await blockTexts(page))[1]).toBe('Feed the fish twice')

  const arrow = editorOf(page).getByRole('button', { name: 'Expand or collapse' })
  await expect(arrow).toHaveAttribute('aria-expanded', 'false')
  await arrow.focus()
  await page.keyboard.press('Enter')
  await expect(arrow).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByText('Hidden words')).toBeVisible()
  await caretAtEnd(page, 2)
  await page.keyboard.press(`${mod}+Enter`)
  await expect(page.getByText('Hidden words')).toBeHidden()
})

test('a reader cannot tick a task, and can scroll wide code and tables with the keyboard', async ({ as }) => {
  const ada = await as('Ada Admin')
  const cleo = await as('Cleo Reader')
  const cells = Array.from({ length: 12 }, (_, i) => `Column number ${i}`)
  const table = `| ${cells.join(' | ')} |\n|${' --- |'.repeat(12)}\n| ${cells.join(' | ')} |`
  const { pageId } = await sharedPage(
    ada,
    [{ userId: cleo.userId, role: 'view' }],
    'Wide',
    `- [ ] Not for Cleo\n\n\`\`\`text\n${'a long line '.repeat(40)}\n\`\`\`\n\n${table}`,
  )
  const page = await openPage(cleo, pageId)
  await expect(editorOf(page).getByRole('checkbox', { name: 'Not for Cleo' })).toBeDisabled()
  for (const name of ['Code', 'Table']) {
    const box = editorOf(page).getByRole('group', { name, exact: true })
    await box.focus()
    await expect(box).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => box.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
  }
  // Whoever may write has the caret for this: no extra stop for the Tab key.
  const writer = await openPage(ada, pageId)
  await expect(blockOfType(writer, 'table')).toBeVisible()
  await expect(editorOf(writer).locator('.tableWrapper[tabindex], .tp-code-pre[tabindex]')).toHaveCount(0)
})

test('a formula in the text is read as its source and opens with Enter', async ({ as }) => {
  const ada = await as('Ada Admin')
  const cleo = await as('Cleo Reader')
  const { pageId } = await sharedPage(ada, [{ userId: cleo.userId, role: 'view' }], 'Formula', 'Area $$a^2$$ here')
  const page = await openPage(ada, pageId)
  const formula = editorOf(page).getByRole('button', { name: 'a^2' })
  await formula.focus()
  await page.keyboard.press('Enter')
  const field = page.getByRole('dialog').getByRole('textbox')
  await expect(field).toBeFocused()
  await field.fill('b^3')
  await page.keyboard.press('Enter')
  const changed = editorOf(page).getByRole('button', { name: 'b^3' })
  await expect(changed).toBeVisible()
  await expect(changed).toBeFocused()
  const reader = await openPage(cleo, pageId)
  await expect(editorOf(reader).getByTestId('inline-math')).toContainText('Formula: b^3')
  await expect(editorOf(reader).getByRole('button', { name: 'b^3' })).toHaveCount(0)
})

test('the toolbar over a selection is reached and used with keys', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Toolbar', 'Some words')
  const page = await openPage(ada, pageId)
  await caretAtEnd(page, 0)
  await page.keyboard.press('Shift+Home')
  const toolbar = page.getByRole('toolbar', { name: 'Formatting' })
  await expect(toolbar).toBeVisible()
  await page.keyboard.press('Alt+F10')
  const buttons = toolbar.getByRole('button')
  await expect(buttons.first()).toBeFocused()
  for (const button of await buttons.all()) expect(await button.evaluate(nameOf)).not.toBe('')
  const bold = toolbar.getByRole('button', { name: 'Bold' })
  for (let i = 0; i < 20 && !(await bold.evaluate((b) => b === document.activeElement)); i++)
    await page.keyboard.press('ArrowRight')
  await expect(bold).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(editorOf(page).locator('strong')).toHaveText('Some words')
  await page.keyboard.press('Escape')
  await expect(editorOf(page)).toBeFocused()
})

const nameOf = (element: Element): string =>
  (element.getAttribute('aria-label') ?? element.getAttribute('title') ?? element.textContent ?? '').trim()

test('the menu of a block and the menu for new blocks work with keys', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Block menu', 'First\n\nSecond')
  const page = await openPage(ada, pageId)
  await caretAtEnd(page, 1)
  await page.keyboard.press('Alt+F10')
  const items = page.getByRole('menuitem')
  await expect(items.first()).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(items.nth(1)).toBeFocused()
  // Escape closes the menu and the text can be written on.
  await page.keyboard.press('Escape')
  await expect(items).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  await page.keyboard.type('!')
  expect(await blockTexts(page)).toContain('Second!')

  await page.keyboard.press('Enter')
  await page.keyboard.type('/quote')
  await expect(page.getByRole('listbox')).toBeVisible()
  const chosen = page.getByRole('option', { selected: true })
  await expect(chosen).toHaveText(/Quote/)
  await page.keyboard.press('Enter')
  await expect(blockOfType(page, 'quote')).toBeVisible()
})

test('the field for a comment announces the people it offers', async ({ as }) => {
  const ada = await as('Ada Admin')
  const cleo = await as('Cleo Reader')
  const { pageId } = await sharedPage(ada, [{ userId: cleo.userId, role: 'comment' }], 'Commented', 'Some words')
  const page = await openPage(cleo, pageId)
  await editorOf(page).getByText('Some words').dblclick()
  await page.getByTestId('comment-selection-button').click()
  const field = page.getByTestId('comment-composer-input')
  await field.pressSequentially('@Ada')
  const option = page.getByRole('option', { name: /Ada Admin/ })
  await expect(option).toBeVisible()
  await expect(field).toHaveAttribute('aria-activedescendant', (await option.getAttribute('id')) ?? 'none')
  expect(await barriers(page)).toEqual([])
  await page.keyboard.press('Enter')
  await expect(field).toHaveValue(/@Ada Admin/)
})
