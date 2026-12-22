import { expect, test } from '../../support/fixtures.ts'
import { openPage, sharedPage } from './editor.ts'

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
