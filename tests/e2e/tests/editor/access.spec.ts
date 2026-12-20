import { expect, test } from '../../support/fixtures.ts'
import { blockTexts, caretAtEnd, editorOf, openPage, saveState, sharedPage } from './editor.ts'

test.describe('roles and the end of a session', () => {
  test('a reader gets read mode: nothing changes when typing', async ({ as }) => {
    const ada = await as('Ada Admin')
    const cleo = await as('Cleo Reader')
    const { pageId } = await sharedPage(ada, [{ userId: cleo.userId, role: 'view' }], 'Read only', 'Fixed text')
    const page = await openPage(cleo, pageId)
    await expect(editorOf(page)).toHaveAttribute('contenteditable', 'false')
    await expect(saveState(page)).toHaveAttribute('data-state', 'readOnly')
    const before = await blockTexts(page)
    await editorOf(page).getByText('Fixed text').click()
    await page.keyboard.type('changed')
    expect(await blockTexts(page)).toEqual(before)
    await expect(page.getByTestId('comment-selection-button')).toHaveCount(0)
  })

  test('a commenter comments on a passage, and the editor sees it', async ({ as }) => {
    const ada = await as('Ada Admin')
    const cleo = await as('Cleo Reader')
    const { pageId } = await sharedPage(
      ada,
      [{ userId: cleo.userId, role: 'comment' }],
      'Commented',
      'The plan is ready for review',
    )
    const c = await openPage(cleo, pageId)
    await expect(editorOf(c)).toHaveAttribute('contenteditable', 'false')
    await editorOf(c).getByText('The plan is ready for review').dblclick()
    await c.getByTestId('comment-selection-button').click()
    await c.getByTestId('comment-composer-input').fill('Which plan exactly?')
    await c.getByTestId('comment-composer-submit').click()
    await expect(editorOf(c).locator('span.bn-thread-mark')).toHaveText('ready')
    await c.getByTestId('open-comments').click()
    await expect(c.getByTestId('comments-panel')).toContainText('Which plan exactly?')

    const a = await openPage(ada, pageId)
    await expect(editorOf(a).locator('span.bn-thread-mark').first()).toBeVisible()
    await a.getByTestId('open-comments').click()
    await expect(a.getByTestId('comments-panel')).toContainText('Which plan exactly?')
    expect(await blockTexts(a)).toEqual(await blockTexts(c))
  })

  test('access withdrawn while typing ends the session with a clear message', async ({ as }) => {
    const ada = await as('Ada Admin')
    const ben = await as('Ben Editor')
    const { spaceId, pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Withdrawn', 'Notes')
    const b = await openPage(ben, pageId)
    await caretAtEnd(b, 0)
    const typing = b.keyboard.type(' and more and more and more', { delay: 40 })
    await ada.api.call('PUT', `/spaces/${spaceId}/grants`, {
      grants: [{ subject: { kind: 'user', id: ada.userId }, role: 'full' }],
    })
    await typing
    // Either the editor ends the session itself, or the app, told about the change first, leaves the page.
    const ended = b.getByTestId('editor-ended').or(b.getByRole('heading', { name: 'Page not found' }))
    await expect(ended).toBeVisible({ timeout: 20_000 })
    await expect(editorOf(b).and(b.locator('[contenteditable="true"]'))).toHaveCount(0)
  })

  test('a page deleted by someone else ends the session', async ({ as }) => {
    const ada = await as('Ada Admin')
    const ben = await as('Ben Editor')
    const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Deleted', 'Soon gone')
    const b = await openPage(ben, pageId)
    await ada.api.call('DELETE', `/pages/${pageId}`)
    await expect(b.getByTestId('editor-ended')).toBeVisible({ timeout: 20_000 })
    await expect(editorOf(b)).toHaveAttribute('contenteditable', 'false')
  })

  test('an outdated app is asked to reload', async ({ as }) => {
    const ada = await as('Ada Admin')
    const { pageId } = await sharedPage(ada, [], 'Outdated', 'Text')
    // The app announces a schema version the server does not know, as an old tab after an update would.
    await ada.page.routeWebSocket(/\/collab/, (socket) => {
      const server = socket.connectToServer()
      socket.onMessage((message) => {
        if (typeof message === 'string') return server.send(message)
        // Same number of digits, so the length prefix of the binary message stays right.
        const text = message.toString('latin1').replace(/"schemaVersion":(\d+)/, (_found, n: string) => {
          return `"schemaVersion":${'9'.repeat(n.length)}`
        })
        server.send(Buffer.from(text, 'latin1'))
      })
    })
    await ada.page.goto(`/p/${pageId}`)
    const notice = ada.page.getByTestId('editor-outdated')
    await expect(notice).toBeVisible({ timeout: 20_000 })
    await expect(notice.getByRole('button')).toBeVisible()
  })

  test('on a phone the page has no sideways scrolling and the toolbar fits', async ({ as }) => {
    const ada = await as('Ada Admin')
    const { pageId } = await sharedPage(
      ada,
      [],
      'Phone',
      '# A rather long heading that has to wrap on a small screen\n\nA paragraph with https://example.com/a/very/long/address/that/does/not/break/easily\n\n| a | b | c | d |\n|---|---|---|---|\n| one | two | three | four |',
    )
    await ada.page.setViewportSize({ width: 390, height: 844 })
    const page = await openPage(ada, pageId)
    const overflow = () =>
      page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(await overflow()).toBeLessThanOrEqual(0)
    await editorOf(page).getByText('A paragraph with').dblclick()
    const toolbar = page.locator('.bn-formatting-toolbar')
    await expect(toolbar).toBeVisible()
    const box = await toolbar.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.x).toBeGreaterThanOrEqual(0)
    expect(box!.x + box!.width).toBeLessThanOrEqual(390)
    expect(await overflow()).toBeLessThanOrEqual(0)
  })
})
