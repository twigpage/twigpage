import { expect, test } from '../../support/fixtures.ts'
import {
  blockTexts,
  caretAtEnd,
  converged,
  cuttableConnection,
  editorOf,
  mod,
  openPage,
  saveState,
  sharedPage,
} from './editor.ts'

test.describe('live editing', () => {
  test('two people type in the same paragraph at the same time', async ({ as }) => {
    const ada = await as('Ada Admin')
    const ben = await as('Ben Editor')
    const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Same paragraph', 'Start:')
    const a = await openPage(ada, pageId)
    const b = await openPage(ben, pageId)
    await caretAtEnd(a, 0)
    await caretAtEnd(b, 0)
    // Almost the same words, so that a letter could be taken for the other person's.
    const [fromAda, fromBen] = [' a note by Ada, as noted', ' a note by Ben, as noted']
    await Promise.all([a.keyboard.type(fromAda, { delay: 30 }), b.keyboard.type(fromBen, { delay: 30 })])
    const [text] = await converged(a, b)
    // Either may come first, but nobody's letters are between those of the other.
    expect([`Start:${fromAda}${fromBen}`, `Start:${fromBen}${fromAda}`]).toContain(text)
  })

  test('a letter of somebody else does not put the caret back that was just moved', async ({ as }) => {
    const ada = await as('Ada Admin')
    const ben = await as('Ben Editor')
    const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Moved caret', 'A line\n\nOther')
    const a = await openPage(ada, pageId)
    const b = await openPage(ben, pageId)
    await caretAtEnd(b, 1)
    const line = editorOf(a).locator('.bn-inline-content').first()
    let expected = 'A line'
    for (let i = 0; i < 4; i++) {
      await line.click({ position: { x: 2, y: 8 } })
      await a.waitForTimeout(200)
      // The page is busy while Ben's letter arrives, so it is the next thing the browser does after moving the caret.
      const moved = line.evaluate((element) => {
        const end = performance.now() + 800
        while (performance.now() < end);
        const selection = getSelection()
        selection?.selectAllChildren(element)
        selection?.collapseToEnd()
      })
      await b.waitForTimeout(150)
      await b.keyboard.type('z')
      await moved
      await a.keyboard.type('x')
      expected += 'x'
      await expect(line).toHaveText(expected)
    }
  })

  test('two people type in different blocks, and the text survives a reload', async ({ as }) => {
    const ada = await as('Ada Admin')
    const ben = await as('Ben Editor')
    const { pageId } = await sharedPage(
      ada,
      [{ userId: ben.userId, role: 'edit' }],
      'Different blocks',
      'First\n\nSecond',
    )
    const a = await openPage(ada, pageId)
    const b = await openPage(ben, pageId)
    await caretAtEnd(a, 0)
    await caretAtEnd(b, 1)
    await Promise.all([a.keyboard.type(' from Ada', { delay: 20 }), b.keyboard.type(' from Ben', { delay: 20 })])
    expect((await converged(a, b)).slice(0, 2)).toEqual(['First from Ada', 'Second from Ben'])
    await expect(saveState(a)).toHaveAttribute('data-state', 'saved')
    await expect(saveState(b)).toHaveAttribute('data-state', 'saved')
    await a.reload()
    await expect(a.locator('[data-testid="page-editor"][data-synced="true"]')).toBeVisible()
    expect((await blockTexts(a)).slice(0, 2)).toEqual(['First from Ada', 'Second from Ben'])
    // People on the page see each other.
    await expect(b.getByTestId('presence').getByText('AA')).toBeVisible()
  })

  test('shows the name of somebody at their caret for as long as they write', async ({ as }) => {
    const ada = await as('Ada Admin')
    const ben = await as('Ben Editor')
    const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Names', 'First\n\nSecond')
    const a = await openPage(ada, pageId)
    const b = await openPage(ben, pageId)
    await caretAtEnd(a, 0)
    await caretAtEnd(b, 1)
    const caret = editorOf(a).locator('.bn-collaboration-cursor__base')
    await expect(caret).toHaveCount(1)
    const label = caret.locator('.bn-collaboration-cursor__label')
    await expect(label).toHaveText('Ben Editor')
    const labelWidth = async () => (await label.boundingBox())?.width ?? 0

    // Writing does not move a caret as the editor sees it, so the editor alone would show no name, or take it away
    // after two seconds in the middle of the sentence.
    const writing = b.keyboard.type(' and Ben goes on writing for quite a while, one word after the other', {
      delay: 80,
    })
    await expect(caret).toHaveAttribute('data-typing')
    await expect.poll(labelWidth).toBeGreaterThan(40)
    await a.waitForTimeout(2500)
    await expect(caret).toHaveAttribute('data-typing')
    expect(await labelWidth()).toBeGreaterThan(40)
    await writing
    // Two seconds after the last letter the name makes room again.
    await expect(caret).not.toHaveAttribute('data-typing', { timeout: 6000 })
    await expect(caret).not.toHaveAttribute('data-active', { timeout: 6000 })
    await expect.poll(labelWidth).toBeLessThan(10)
  })

  test('undo takes back only the own changes', async ({ as }) => {
    const ada = await as('Ada Admin')
    const ben = await as('Ben Editor')
    const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Undo', 'One\n\nTwo')
    const a = await openPage(ada, pageId)
    const b = await openPage(ben, pageId)
    await caretAtEnd(a, 0)
    await a.keyboard.type(' plus Ada')
    await caretAtEnd(b, 1)
    await b.keyboard.type(' plus Ben')
    await converged(a, b)
    await a.keyboard.press(`${mod}+z`)
    const blocks = await converged(a, b)
    expect(blocks.slice(0, 2)).toEqual(['One', 'Two plus Ben'])
  })

  test('keeps typing while offline and sends the changes when back', async ({ as }) => {
    const ada = await as('Ada Admin')
    const ben = await as('Ben Editor')
    const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Offline', 'Line')
    const a = await openPage(ada, pageId)
    const network = await cuttableConnection(ben.page)
    const b = await openPage(ben, pageId)
    await network.cut()
    await expect(saveState(b)).toHaveAttribute('data-state', 'offline', { timeout: 20_000 })
    await expect(b.getByTestId('editor-offline')).toBeVisible()
    await caretAtEnd(b, 0)
    await b.keyboard.type(' typed offline')
    await expect(editorOf(b)).toContainText('typed offline')

    // Changes that have not reached the server make the browser ask before leaving.
    let asked = false
    b.once('dialog', async (dialog) => {
      asked = dialog.type() === 'beforeunload'
      await dialog.dismiss()
    })
    await b.close({ runBeforeUnload: true })
    await expect.poll(() => asked).toBe(true)

    await network.restore()
    await expect(saveState(b)).toHaveAttribute('data-state', 'saved', { timeout: 30_000 })
    await expect.poll(async () => (await blockTexts(a))[0]).toBe('Line typed offline')
  })

  test('switching pages leaves no live connection behind', async ({ as }) => {
    const ada = await as('Ada Admin')
    const space = await ada.api.createSpace(`Switching ${Date.now()}`)
    const pages = await Promise.all(['One', 'Two', 'Three'].map((title) => ada.api.createPage(space.id, title)))
    const open = new Set<string>()
    let opened = 0
    ada.page.on('websocket', (socket) => {
      if (!socket.url().includes('/collab')) return
      opened++
      open.add(socket.url() + opened)
      const key = socket.url() + opened
      socket.on('close', () => open.delete(key))
    })
    await openPage(ada, pages[0]!.id)
    for (const page of [pages[1]!, pages[2]!, pages[0]!]) {
      await ada.page.getByRole('treeitem', { name: page.title, exact: true }).click()
      await expect(ada.page.locator('[data-testid="page-editor"][data-synced="true"]')).toBeVisible()
      await expect(ada.page.getByTestId('page-title')).toHaveValue(page.title)
    }
    await expect.poll(() => open.size).toBe(1)
    expect(opened).toBeGreaterThanOrEqual(1)
  })
})
