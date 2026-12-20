import { expect, test } from '../../support/fixtures.ts'
import { blockOfType, editorOf, insertWithSlash, openPage, reloadEditor, sharedPage } from './editor.ts'

/** Text blocks: inserted from the slash menu and typed into. */
const TEXT_BLOCKS: [query: string, type: string, text: string][] = [
  ['Heading 1', 'heading', 'A heading'],
  ['Bullet list', 'bulletListItem', 'A bullet'],
  ['Numbered list', 'numberedListItem', 'A number'],
  ['Check list', 'checkListItem', 'A task'],
  ['Toggle list', 'toggleListItem', 'A toggle'],
  ['Quote', 'quote', 'A quote'],
  ['Callout', 'callout', 'A callout'],
  ['Code block', 'codeBlock', 'const answer = 42'],
]

test('every block type can be inserted, edited and reloaded', async ({ as }) => {
  test.setTimeout(180_000)
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'All blocks')
  const page = await openPage(ada, pageId)

  for (const [query, , text] of TEXT_BLOCKS) {
    await insertWithSlash(page, query)
    await page.keyboard.type(text)
  }
  await insertWithSlash(page, 'Divider')
  await insertWithSlash(page, 'Table', /^Table Table with/)
  await insertWithSlash(page, 'Diagram')
  // Enter confirms the source popup; Shift+Enter starts a new line in it.
  await page.keyboard.type('graph TD')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('A-->B')
  await page.keyboard.press('Enter')
  await insertWithSlash(page, 'Formula', /^Formula/)
  await page.keyboard.type('x^2 + y^2')
  await page.keyboard.press('Enter')
  await insertWithSlash(page, 'Table of contents')
  await insertWithSlash(page, 'Sub-pages')
  await insertWithSlash(page, '2 columns')
  await insertWithSlash(page, 'Bookmark')
  await page.getByTestId('bookmark-url').fill('https://example.com/guide')
  await page.getByTestId('bookmark-title').fill('The guide')
  await page.getByTestId('bookmark-save').click()

  await reloadEditor(page)
  for (const [, type, text] of TEXT_BLOCKS) await expect(blockOfType(page, type).first()).toContainText(text)
  for (const type of ['divider', 'table', 'mermaid', 'math', 'tableOfContents', 'childPages', 'bookmark'])
    await expect(blockOfType(page, type)).toHaveCount(1)
  await expect(
    page.getByTestId('mermaid-block').locator('svg[aria-roledescription^="flowchart"]').first(),
  ).toBeVisible()
  await expect(blockOfType(page, 'math').locator('.katex').first()).toBeVisible()
  await expect(page.getByTestId('bookmark')).toContainText('The guide')
  await expect(page.getByTestId('toc-entry')).toContainText(['A heading'])
  await expect(page.getByTestId('column-list')).toHaveCount(1)
  await expect(page.getByTestId('column')).toHaveCount(2)
})

test('a broken diagram shows the error and keeps its source', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Diagrams', '```mermaid\ngraph TD\nA-->\n```')
  const page = await openPage(ada, pageId)
  const block = page.getByTestId('mermaid-block')
  await expect(block).toBeVisible()
  await expect(block).toContainText('The diagram has an error')
  // Opening the source shows the full message and keeps the source editable.
  await block.click()
  await expect(page.getByTestId('mermaid-error')).toBeVisible()
  await reloadEditor(page)
  await expect(blockOfType(page, 'mermaid')).toHaveCount(1)
  const source = await page.evaluate(
    () => document.querySelector('.bn-block-content[data-content-type="mermaid"] code')?.textContent ?? '',
  )
  expect(source).toContain('A-->')
})

test('blocks of unknown type stay as a placeholder and cannot be edited', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Imported')
  await ada.api.call('POST', `/pages/${pageId}/edits`, {
    operations: [
      {
        op: 'append',
        blocks: [
          { type: 'unknown', props: { kind: 'embed', text: 'An embedded calendar', source: 'import', data: '{}' } },
        ],
      },
    ],
  })
  const page = await openPage(ada, pageId)
  const placeholder = page.getByTestId('unknown-block')
  await expect(placeholder).toContainText('An embedded calendar')
  await expect(placeholder).toContainText('embed')
  await placeholder.click()
  await page.keyboard.type('xyz')
  await expect(placeholder).not.toContainText('xyz')
})

test('uploads an image and shows it after a reload', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Pictures')
  const page = await openPage(ada, pageId)
  await insertWithSlash(page, 'Image', /^Image/)
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC',
    'base64',
  )
  const uploaded = page.waitForResponse((response) => response.url().includes(`/pages/${pageId}/files`))
  await page
    .locator('.bn-panel input[type="file"]')
    .setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: png })
  const answer = await uploaded
  expect(answer.ok()).toBe(true)
  const image = editorOf(page).locator('img').first()
  await expect(image).toBeVisible({ timeout: 20_000 })
  await reloadEditor(page)
  await expect(editorOf(page).locator('img').first()).toHaveJSProperty('complete', true)
  const src = await editorOf(page).locator('img').first().getAttribute('src')
  expect(src).toMatch(/\/api\/v1\/files\//)
})

test('shows a PDF file in the page, in the viewer of the browser', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Manual')
  const page = await openPage(ada, pageId)
  const pdf = await page.pdf({ format: 'A5' })
  await insertWithSlash(page, 'PDF', /^File/)
  const uploaded = page.waitForResponse((response) => response.url().includes(`/pages/${pageId}/files`))
  await page
    .locator('.bn-panel input[type="file"]')
    .setInputFiles({ name: 'manual.pdf', mimeType: 'application/pdf', buffer: pdf })
  expect((await uploaded).ok()).toBe(true)
  await expect(page.getByTestId('pdf-open').or(page.getByTestId('pdf-preview')).first()).toBeVisible({
    timeout: 20_000,
  })
  const hasViewer = await page.evaluate(() => navigator.pdfViewerEnabled)
  test.skip(!hasViewer, 'this browser has no viewer for PDF files and shows a link instead')
  // The fallback inside the preview only shows when the browser was not allowed to load the file.
  const shown = page.waitForResponse((response) => /\/api\/v1\/files\//.test(response.url()))
  await reloadEditor(page)
  // Asked again here: the browser may have the file already, and then the answer it gets names no type.
  const file = await ada.context.request.get((await shown).url())
  expect(file.headers()['content-type']).toBe('application/pdf')
  await expect(page.getByTestId('pdf-preview')).toBeVisible()
  await expect(page.getByTestId('pdf-open')).toBeHidden()
  await expect
    .poll(() => page.frames().some((frame) => /\/api\/v1\/files\//.test(frame.url())), { timeout: 20_000 })
    .toBe(true)
})
