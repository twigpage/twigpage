import { expect, test } from '../../support/fixtures.ts'
import { sideways } from '../../support/screen-checks.ts'
import { editorOf, openPage, picture, sharedPage } from './editor.ts'

test('versions and comments stand at the edge of a wide window, as high as the window', async ({ as }) => {
  const viewport = { width: 2200, height: 1000 }
  const ada = await as('Ada Admin', { viewport })
  const { pageId } = await sharedPage(ada, [], 'Wide window', 'Some text to read beside the panel.')
  const page = await openPage(ada, pageId)
  const title = page.getByTestId('page-title')
  const alone = (await title.boundingBox())!

  for (const [open, panel, close] of [
    ['open-versions', 'versions-panel', 'versions-close'],
    ['open-comments', 'comments-panel', 'comments-panel-close'],
  ] as const) {
    await page.getByTestId(open).click()
    await expect(page.getByTestId(panel)).toBeVisible()
    const box = (await page.getByTestId(panel).boundingBox())!
    // Not in the middle of the page beside the text, where it once stood on wide screens.
    expect(Math.round(box.x + box.width)).toBe(viewport.width)
    expect(Math.round(box.y)).toBe(0)
    expect(Math.round(box.height)).toBe(viewport.height)
    // The page keeps its width and moves over as a whole: the panel takes its room from the margin.
    const beside = (await title.boundingBox())!
    expect(Math.round(beside.width)).toBe(Math.round(alone.width))
    expect(beside.x + beside.width).toBeLessThan(box.x)
    await page.getByTestId(close).click()
    await expect(page.getByTestId(panel)).toHaveCount(0)
  }
  expect(Math.round((await title.boundingBox())!.x)).toBe(Math.round(alone.x))
})

test('nothing sticks out to the side: at no width of the window, and not beside a panel', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Narrow and wide', 'Text above a picture that was made wide.')
  const url = await ada.api.upload(pageId, { name: 'wide.png', mimeType: 'image/png', buffer: picture })
  await ada.api.call('POST', `/pages/${pageId}/edits`, {
    operations: [{ op: 'append', blocks: [{ type: 'image', props: { url, name: 'wide.png', previewWidth: 700 } }] }],
  })
  const page = await openPage(ada, pageId)
  const image = editorOf(page).locator('img')
  await expect(image).toBeVisible()
  // The room of the block handles reaches past the text; a picture keeps the width it was given only if it fits.
  for (const width of [1440, 1139, 1000, 901, 900, 769, 768, 700, 641, 640, 390]) {
    await page.setViewportSize({ width, height: 800 })
    expect(await sideways(page), `window of ${width} px`).toBe(0)
    const text = (await editorOf(page).locator('.bn-block-content').first().boundingBox())!
    const shown = (await image.boundingBox())!
    expect(shown.x + shown.width, `picture in a window of ${width} px`).toBeLessThanOrEqual(text.x + text.width + 1)
  }
  // Beside a panel the page has less room than the window says.
  for (const width of [1440, 1100]) {
    await page.setViewportSize({ width, height: 800 })
    for (const [open, panel, close] of [
      ['open-versions', 'versions-panel', 'versions-close'],
      ['open-comments', 'comments-panel', 'comments-panel-close'],
    ] as const) {
      await page.getByTestId(open).click()
      await expect(page.getByTestId(panel)).toBeVisible()
      expect(await sideways(page), `${panel} in a window of ${width} px`).toBe(0)
      const beside = (await page.getByTestId(panel).boundingBox())!
      const shown = (await image.boundingBox())!
      expect(shown.x + shown.width, `picture beside ${panel}, ${width} px`).toBeLessThanOrEqual(beside.x)
      await page.getByTestId(close).click()
      await expect(page.getByTestId(panel)).toHaveCount(0)
    }
  }
})
