import { expect, test } from '../../support/fixtures.ts'
import { editorOf, openPage, sharedPage } from './editor.ts'

/** Forty headings: the table of contents is taller than the window. */
const markdown = ['::toc', ...Array.from({ length: 40 }, (_, i) => `## Part ${i + 1}\n\nText of part ${i + 1}.`)].join(
  '\n\n',
)

for (const typing of [false, true]) {
  test(`an entry far down a table of contents leads to its heading${typing ? ', also while somebody writes' : ''}`, async ({
    as,
  }) => {
    const ada = await as('Ada Admin')
    const { pageId } = await sharedPage(ada, [], 'Contents', markdown)
    const page = await openPage(ada, pageId)
    if (typing) {
      await editorOf(page).getByText('Text of part 3.').click()
      await page.keyboard.type(' typed')
    }
    await page
      .getByTestId('toc-entry')
      .filter({ hasText: /^Part 40$/ })
      .click()
    await expect(editorOf(page).getByRole('heading', { name: 'Part 40', exact: true })).toBeInViewport()
    await expect(page).toHaveURL(/#/)
  })
}

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  test('a tap on an entry far down a table of contents leads to its heading', async ({ as }) => {
    const ada = await as('Ada Admin')
    const { pageId } = await sharedPage(ada, [], 'Contents', markdown)
    const page = await openPage(ada, pageId)
    const entry = page.getByTestId('toc-entry').filter({ hasText: /^Part 40$/ })
    await entry.scrollIntoViewIfNeeded()
    await entry.tap()
    await expect(editorOf(page).getByRole('heading', { name: 'Part 40', exact: true })).toBeInViewport()
  })
})
