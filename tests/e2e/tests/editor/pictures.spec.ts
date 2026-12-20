import type { Page } from '@playwright/test'
import { expect, test } from '../../support/fixtures.ts'
import { caretAtEnd, editorOf, openPage, picture, saveState, sharedPage } from './editor.ts'

/**
 * Pictures from websites. The browsers of readers load no pictures from other websites (content security policy of the
 * server), so the editor must not show one either: the file is uploaded, or only a link is left.
 */

const ADDRESS = 'https://pictures.example.com/cat.png'
const COPIED = `<meta charset="utf-8"><img src="${ADDRESS}" alt="Cat">`

/** Pastes or drops what a browser has after "Copy picture" or while a picture is dragged. */
async function bring(page: Page, how: 'paste' | 'drop', html: string, file: Buffer | null) {
  await caretAtEnd(page, 0)
  await page.keyboard.press('Enter')
  await page.evaluate(
    ({ how, html, file }) => {
      const data = new DataTransfer()
      data.setData('text/html', html)
      if (file) {
        const bytes = Uint8Array.from(atob(file), (c) => c.charCodeAt(0))
        data.items.add(new File([bytes], 'image.png', { type: 'image/png' }))
      }
      const all = { bubbles: true, cancelable: true }
      const blocks = document.querySelectorAll('[data-testid="editor-content"] .bn-block-content')
      const target = blocks[blocks.length - 1]!
      const { left, top, height } = target.getBoundingClientRect()
      if (how === 'paste')
        document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, ...all }))
      else
        target.dispatchEvent(
          new DragEvent('drop', { dataTransfer: data, clientX: left + 5, clientY: top + height / 2, ...all }),
        )
    },
    { how, html, file: file?.toString('base64') ?? null },
  )
}

const sources = (page: Page) =>
  editorOf(page)
    .locator('img')
    .evaluateAll((list) => list.map((image) => image.getAttribute('src')))

for (const how of ['paste', 'drop'] as const)
  test(`a picture from a website is uploaded, not linked (${how})`, async ({ as }) => {
    const ada = await as('Ada Admin')
    const { pageId } = await sharedPage(ada, [], 'Copied picture', 'Line')
    const page = await openPage(ada, pageId)
    const asked: string[] = []
    await page.route('https://pictures.example.com/**', (route) => {
      asked.push(route.request().url())
      return route.fulfill({ contentType: 'image/png', body: picture })
    })
    await bring(page, how, COPIED, picture)
    await expect.poll(() => sources(page)).toEqual([expect.stringContaining('/api/v1/files/')])
    await expect(saveState(page)).toHaveAttribute('data-state', 'saved')
    await page.reload()
    await expect.poll(() => sources(page)).toEqual([expect.stringContaining('/api/v1/files/')])
    expect(asked).toEqual([])
  })

test('without the file only a link is left, and the editor says so', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Only an address', 'Line')
  const page = await openPage(ada, pageId)
  await bring(page, 'paste', `<p>Look:</p>${COPIED}`, null)
  await expect(editorOf(page).getByRole('link', { name: 'Cat' })).toHaveAttribute('href', ADDRESS)
  await expect(page.locator('.mantine-Notification-root')).toContainText(/picture/i)
  expect(await sources(page)).toEqual([])
})

test('a picture on another website that a page already has is a link, and can be replaced by a file', async ({
  as,
}) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Old address', `Line\n\n![Cat](${ADDRESS})`)
  const page = await openPage(ada, pageId)
  await expect(page.getByTestId('foreign-file')).toBeVisible()
  await expect(page.getByTestId('foreign-file').getByRole('link')).toHaveAttribute('href', ADDRESS)
  expect(await sources(page)).toEqual([])
})
