import { expect, type Page } from '@playwright/test'
import pg from 'pg'
import { test } from '../../support/fixtures.ts'
import { blockTexts, caretAtEnd, cuttableConnection, editorOf, openPage, saveState, sharedPage } from './editor.ts'

/** What happens to text that is not on the server: the warning of the browser, and a database put back to a backup. */

/** Tries to close the tab; says whether the browser asked first. The tab stays open if it did. */
async function asksWhenClosing(page: Page): Promise<boolean> {
  const asked = page.waitForEvent('dialog').then(async (dialog) => {
    await dialog.dismiss()
    return dialog.type() === 'beforeunload'
  })
  const closed = page.waitForEvent('close').then(() => false)
  await page.close({ runBeforeUnload: true })
  return Promise.race([asked, closed])
}

test('leaving is only questioned while something is not saved', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Leaving', 'Line')
  const network = await cuttableConnection(ada.page)
  const page = await openPage(ada, pageId)
  await caretAtEnd(page, 0)
  await page.keyboard.type(' saved')
  await expect(saveState(page)).toHaveAttribute('data-state', 'saved')
  await network.cut()
  await expect(saveState(page)).toHaveAttribute('data-state', 'offline', { timeout: 20_000 })
  await page.keyboard.type(' unsaved')
  await expect(editorOf(page)).toContainText('saved unsaved')
  expect(await asksWhenClosing(page)).toBe(true)

  await network.restore()
  await expect(saveState(page)).toHaveAttribute('data-state', 'saved', { timeout: 30_000 })
  await network.cut()
  await expect(saveState(page)).toHaveAttribute('data-state', 'offline', { timeout: 20_000 })
  // Offline, but everything is on the server.
  expect(await asksWhenClosing(page)).toBe(false)
})

/** The document of a page as it is in the database. */
async function database() {
  const { TWIGPAGE_DEV_HOST: host = '127.0.0.1', E2E_DATABASE: name } = process.env
  const client = new pg.Client(`postgres://twigpage:twigpage-dev@${host}:5440/${name}`)
  await client.connect()
  return client
}

test('a restored database: unsent text can be copied, then the page goes on with the restored text', async ({ as }) => {
  test.setTimeout(120_000)
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  // As on a server with plain HTTP, where the browser has no clipboard for pages.
  await ben.page.addInitScript(() => {
    Object.defineProperty(window, 'isSecureContext', { value: false })
    Object.defineProperty(navigator, 'clipboard', { value: undefined })
  })
  const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Restored', 'From the backup')
  const db = await database()
  try {
    const stored = async () => {
      const { rows } = await db.query('select ydoc, revision from page_docs where page_id = $1', [pageId])
      return { ydoc: rows[0].ydoc as Buffer, revision: Number(rows[0].revision) }
    }
    const backup = await stored()
    const network = await cuttableConnection(ben.page)
    const b = await openPage(ben, pageId)
    const a = await openPage(ada, pageId)
    await caretAtEnd(a, 0)
    await a.keyboard.type(', written after the backup')
    await expect(saveState(a)).toHaveAttribute('data-state', 'saved')
    await expect(editorOf(b)).toContainText('written after the backup')
    await expect.poll(async () => (await stored()).revision).toBeGreaterThan(backup.revision)

    await network.cut()
    await expect(saveState(b)).toHaveAttribute('data-state', 'offline', { timeout: 20_000 })
    await caretAtEnd(b, 0)
    await b.keyboard.type(', and the words of Ben')

    // The server forgets a document when nobody has it open; then the database goes back to the backup.
    await a.goto('/')
    await a.waitForTimeout(4000)
    await db.query('update page_docs set ydoc = $2, revision = $3 where page_id = $1', [
      pageId,
      backup.ydoc,
      backup.revision,
    ])
    await openPage(ada, pageId)
    expect((await blockTexts(a))[0]).toBe('From the backup')
    await caretAtEnd(a, 0)
    await a.keyboard.type(' and on')

    await network.restore()
    const notice = b.getByTestId('editor-restored')
    await expect(notice).toBeVisible({ timeout: 30_000 })
    await expect(editorOf(b)).toHaveAttribute('contenteditable', 'false')
    // The words of Ben exist only in this tab.
    expect(await asksWhenClosing(b)).toBe(true)

    await b.evaluate(() => {
      document.addEventListener('copy', () => {
        const field = document.activeElement as HTMLTextAreaElement
        Object.assign(window, { copied: field.value.slice(field.selectionStart, field.selectionEnd) })
      })
    })
    await notice.getByTestId('copy-unsaved').click()
    await expect
      .poll(() => b.evaluate(() => (window as unknown as { copied?: string }).copied?.trim()))
      .toMatch(/^From the backup.*, written after the backup, and the words of Ben/)

    // The text is safe now, so nothing asks any more.
    const dialogs: string[] = []
    b.on('dialog', (dialog) => {
      dialogs.push(dialog.type())
      void dialog.accept()
    })
    await notice.getByRole('button', { name: 'Reload' }).click()
    await expect(saveState(b)).toHaveAttribute('data-state', 'saved', { timeout: 30_000 })
    await expect(notice).toHaveCount(0)
    expect(dialogs).toEqual([])
    await expect.poll(async () => (await blockTexts(b))[0]).toBe('From the backup and on')
    await caretAtEnd(b, 0)
    await b.keyboard.type(' together')
    await expect.poll(async () => (await blockTexts(a))[0]).toBe('From the backup and on together')
  } finally {
    await db.end()
  }
})
