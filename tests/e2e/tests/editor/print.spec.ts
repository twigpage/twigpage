import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, type Page } from '@playwright/test'
import { test } from '../../support/fixtures.ts'
import { fullPage, ROWS } from './all-blocks.ts'
import { editorOf, openPage, sharedPage } from './editor.ts'

/** Printing is tested with the PDF the browser makes of a page. Needs `pdftotext` and `pdftoppm` (poppler). */

interface Sheets {
  /** The text of every sheet. */
  texts: string[]
  /** Target addresses of the links. */
  links: string
  /** The colour in the corner of the first sheet, as `r g b`. */
  corner: string
}

async function sheets(page: Page): Promise<Sheets> {
  const folder = mkdtempSync(join(tmpdir(), 'twigpage-print-'))
  try {
    const file = join(folder, 'page.pdf')
    const pdf = await page.pdf({ format: 'A4', preferCSSPageSize: true, tagged: false })
    writeFileSync(file, pdf)
    const texts = execFileSync('pdftotext', ['-layout', file, '-']).toString().split('\f').slice(0, -1)
    execFileSync('pdftoppm', ['-r', '20', '-l', '1', '-singlefile', file, join(folder, 'first')])
    const picture = execFileSync('cat', [join(folder, 'first.ppm')])
    // P6, width and height, 255, then three bytes for each dot.
    const start = picture.indexOf('\n255\n') + 5
    const corner = [...picture.subarray(start, start + 3)].join(' ')
    return { texts, links: pdf.toString('latin1'), corner }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/** The menu entry calls the print function of the browser when everything is drawn; a test cannot answer its dialog. */
async function withoutDialog(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.print = () => Object.assign(window, { printCalls: printCalls() + 1 })
    const printCalls = () => (window as unknown as { printCalls?: number }).printCalls ?? 0
  })
}

test('"Print or save as PDF" draws the whole page and prints only its content', async ({ as }) => {
  test.setTimeout(180_000)
  const ada = await as('Ada Admin', { colorScheme: 'dark' })
  const { pageId, lastWords } = await fullPage(ada, 'Printed page', 14)
  await withoutDialog(ada.page)
  const page = await openPage(ada, pageId)
  await page.getByTestId('page-more').click()
  await page.getByTestId('print-page').click()
  await page.waitForFunction(() => 'printCalls' in window, null, { timeout: 60_000 })
  const { texts, links, corner } = await sheets(page)
  const text = texts.join('\n')

  expect(texts.length).toBeGreaterThan(10)
  expect(texts[0]).toContain('Printed page')
  expect(texts.at(-1)).toContain(lastWords)
  // Every section completely: formula and diagram are drawn (their words are in the picture), toggles are open.
  for (let i = 1; i <= 14; i++) {
    expect(text).toContain(`Section ${i}`)
    expect(text).toContain(`Hidden text of toggle ${i}`)
    expect(text).toContain(`Choice ${i}`)
    // The end of a line of code that is wider than the sheet.
    expect(text.replace(/\s+/g, ' ')).toContain(`end of line ${i} return`)
  }
  // All rows and the last column of the database table, far more than its window shows.
  expect(text).toContain(`Task number ${ROWS}`)
  expect(text).toContain('Notes')
  expect(text).toMatch(/song\.mp3/)
  // Nothing of the app around it: navigation, buttons, hints in empty fields.
  for (const word of ['Search', 'Trash', 'Settings', 'Share', 'Comments', 'Saved', 'TypeScript', 'Enter text'])
    expect(text).not.toContain(word)
  // Links lead to their targets, and paper is white although the app is dark.
  expect(links).toContain('https://example.com/1')
  expect(corner).toBe('255 255 255')
  // No heading is the last thing on a sheet (the first one ends with the table of contents).
  for (const sheet of texts.slice(1))
    expect(sheet.trim().split('\n').at(-1)).not.toMatch(/^\s*(Section|Details of) \d+\s*$/)

  // Afterwards the editor is as before.
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
  await expect(page.locator('html')).toHaveAttribute('data-mantine-color-scheme', 'dark')
  await expect(page.locator('html[data-tp-printing]')).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { printCalls: number }).printCalls)).toBe(1)
  await expect(editorOf(page)).toHaveAttribute('contenteditable', 'true')
})

test('the print command of the browser gives the whole text as well', async ({ as }) => {
  test.setTimeout(120_000)
  const ada = await as('Ada Admin', { colorScheme: 'dark' })
  const { pageId, lastWords } = await fullPage(ada, 'Quickly printed', 8)
  const page = await openPage(ada, pageId)
  await editorOf(page).getByText('Paragraph 1.1').click()
  const { texts, corner } = await sheets(page)
  const text = texts.join('\n')
  expect(texts.length).toBeGreaterThan(5)
  expect(texts.at(-1)).toContain(lastWords)
  for (let i = 1; i <= 8; i++) {
    expect(text).toContain(`Details of ${i}`)
    expect(text).toContain(`Hidden text of toggle ${i}`)
    expect(text.replace(/\s+/g, ' ')).toContain(`end of line ${i} return`)
  }
  expect(text).not.toContain('Search')
  expect(corner).toBe('255 255 255')
  // The browser fires both events itself here; the app is dark again.
  await expect(page.locator('html')).toHaveAttribute('data-mantine-color-scheme', 'dark')
})

test('marks of comments are not printed, and a reader can print', async ({ as }) => {
  const ada = await as('Ada Admin')
  const cleo = await as('Cleo Reader')
  const { pageId } = await sharedPage(
    ada,
    [{ userId: cleo.userId, role: 'comment' }],
    'Reviewed',
    'The plan is ready for review',
  )
  await withoutDialog(cleo.page)
  const page = await openPage(cleo, pageId)
  await editorOf(page).getByText('The plan is ready for review').dblclick()
  await page.getByTestId('comment-selection-button').click()
  await page.getByTestId('comment-composer-input').fill('Which plan exactly?')
  await page.getByTestId('comment-composer-submit').click()
  const mark = editorOf(page).locator('span.bn-thread-mark')
  await expect(mark).toBeVisible()
  await page.getByTestId('open-comments').click()
  await page.getByTestId('page-more').click()
  await page.getByTestId('print-page').click()
  await page.waitForFunction(() => 'printCalls' in window, null, { timeout: 30_000 })
  const { texts } = await sheets(page)
  expect(texts).toHaveLength(1)
  expect(texts[0]).toContain('The plan is ready for review')
  expect(texts[0]).not.toContain('Which plan')
  await page.emulateMedia({ media: 'print' })
  const look = await mark.evaluate((element) => {
    const { backgroundColor, borderBottomWidth } = getComputedStyle(element)
    return { backgroundColor, borderBottomWidth }
  })
  expect(look).toEqual({ backgroundColor: 'rgba(0, 0, 0, 0)', borderBottomWidth: '0px' })
})
