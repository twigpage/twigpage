import type { Page } from '@playwright/test'
import { expect, test } from '../../support/fixtures.ts'
import { blockTexts, caretAtEnd, converged, editorOf, mod, openPage, saveState, sharedPage } from './editor.ts'

/**
 * Two people on one page with a slow connection: one writes into a block that the other one has just moved or removed.
 * The words go with the block, or their author hears that they are not on the page. Never lost without notice.
 */

/** Lets a test hold back what the server sends to a page. What the page sends arrives at once. */
async function holdableConnection(page: Page): Promise<{ hold(): void; release(): void }> {
  let held: (() => void)[] | null = null
  await page.routeWebSocket(/\/collab/, (socket) => {
    const server = socket.connectToServer()
    socket.onMessage((message) => server.send(message))
    server.onMessage((message) => {
      const arrive = () => socket.send(message)
      if (held) held.push(arrive)
      else arrive()
    })
  })
  return {
    hold() {
      held = []
    },
    release() {
      for (const arrive of held ?? []) arrive()
      held = null
    },
  }
}

const texts = async (page: Page) => (await blockTexts(page)).filter((text) => text !== '')

test('words for a block that somebody moves or removes go with it, or come back to their author', async ({ as }) => {
  test.setTimeout(120_000)
  const [ada, ben] = [await as('Ada Admin'), await as('Ben Editor')]
  await ben.page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => void Object.assign(window, { copied: text }) },
    })
  })
  const { pageId } = await sharedPage(
    ada,
    [{ userId: ben.userId, role: 'edit' }],
    'Late words',
    'First\n\nSecond\n\nThird\n\nFourth',
  )
  const connection = await holdableConnection(ben.page)
  const a = await openPage(ada, pageId)
  const b = await openPage(ben, pageId)
  const notice = b.getByTestId('editor-displaced')

  connection.hold()
  await caretAtEnd(a, 0)
  await a.keyboard.press(`${mod}+Shift+ArrowDown`)
  await expect.poll(() => texts(a)).toEqual(['Second', 'First', 'Third', 'Fourth'])
  await caretAtEnd(b, 0)
  await b.keyboard.type(' moved along', { delay: 30 })
  await caretAtEnd(b, 1)
  await b.keyboard.type(' stays', { delay: 30 })
  await expect.poll(() => texts(a)).toEqual(['Second stays', 'First moved along', 'Third', 'Fourth'])
  connection.release()
  expect((await converged(a, b)).slice(0, 4)).toEqual(['Second stays', 'First moved along', 'Third', 'Fourth'])
  await expect(notice).toHaveCount(0)

  connection.hold()
  await caretAtEnd(a, 2)
  await a.keyboard.press('Shift+Home')
  await a.keyboard.press('Backspace')
  await a.keyboard.press('Backspace')
  await expect.poll(() => texts(a)).toEqual(['Second stays', 'First moved along', 'Fourth'])
  await caretAtEnd(b, 2)
  await b.keyboard.type(' IMPORTANT words', { delay: 30 })
  await expect(editorOf(b)).toContainText('Third IMPORTANT words')
  await expect(saveState(b)).toHaveAttribute('data-state', 'saving')
  connection.release()
  await expect(notice).toContainText('These words are not on the page:')
  await expect(b.getByTestId('displaced-words')).toHaveText('IMPORTANT words')
  await expect(saveState(b)).toHaveAttribute('data-state', 'saved', { timeout: 20_000 })
  expect(await converged(a, b)).not.toContain('Third IMPORTANT words')
  await expect(a.getByTestId('editor-displaced')).toHaveCount(0)

  const { items } = await ada.api.call<{ items: { id: string; name: string | null }[] }>(
    'GET',
    `/pages/${pageId}/versions`,
  )
  const version = items.find(({ name }) => name?.includes('moved or removed'))
  const { markdown } = await ada.api.call<{ markdown: string }>(
    'GET',
    `/versions/${version?.id}/content?format=markdown`,
  )
  expect(markdown.trim()).toMatch(/IMPORTANT words$/)

  await notice.getByTestId('copy-unsent').click()
  await expect(notice).toHaveCount(0)
  expect(await b.evaluate(() => (window as unknown as { copied?: string }).copied)).toBe('IMPORTANT words')
})
