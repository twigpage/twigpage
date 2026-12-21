import type { Page } from '@playwright/test'
import { type Api, expect, reloadApp, showSpace, spaceSection, test, treeItem, unique } from '../support/fixtures.ts'
import { holdRequests } from '../support/requests.ts'
import { blockTexts, caretAtEnd, openPage } from './editor/editor.ts'

interface TreeNode {
  id: string
  title: string
  parentId: string | null
}

const childrenOf = (api: Api, spaceId: string, parentId?: string) =>
  api.call<TreeNode[]>('GET', `/spaces/${spaceId}/tree${parentId ? `?parentId=${parentId}` : ''}`)

const titles = (nodes: TreeNode[]) => nodes.map((n) => n.title)

/**
 * Drags with real pointer events in small steps, as dnd-kit needs movement beyond its activation distance. The target
 * is measured after the drag has started and again on every attempt, because sections above the tree (recent pages)
 * may still be loading and shift the rows.
 */
async function drag(page: Page, from: string, to: string, where: 'inside' | 'before' | 'after') {
  const source = await treeItem(page, from).boundingBox()
  if (!source) throw new Error(`row ${from} not visible`)
  const y = { before: 0.1, inside: 0.5, after: 0.9 }[where]
  await page.mouse.move(source.x + 40, source.y + source.height / 2)
  await page.mouse.down()
  await page.mouse.move(source.x + 40, source.y + source.height / 2 + 10, { steps: 4 })
  await expect(async () => {
    const target = await treeItem(page, to).boundingBox()
    if (!target) throw new Error(`row ${to} not visible`)
    await page.mouse.move(target.x + 60, target.y + target.height * y, { steps: 8 })
    await expect(treeItem(page, to)).toHaveAttribute('data-drop', where, { timeout: 1000 })
  }).toPass({ timeout: 10_000 })
  await page.mouse.up()
}

test('creates a page from the sidebar and saves the title while typing', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Create'))
  await reloadApp(ada.page)
  await showSpace(ada.page, space.id)
  await spaceSection(ada.page, space.id).getByTestId('new-page').click()
  await expect(ada.page).toHaveURL(/\/p\/[0-9a-f-]{36}$/)
  const title = ada.page.getByTestId('page-title')
  await expect(title).toBeFocused()
  await title.pressSequentially('Meeting notes')
  await expect(treeItem(ada.page, 'Meeting notes')).toBeVisible()
  await expect.poll(async () => titles(await childrenOf(ada.api, space.id))).toEqual(['Meeting notes'])
})

test('renames inline, duplicates, and deletes with undo', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Edit'))
  await ada.api.createPage(space.id, 'Draft')
  await reloadApp(ada.page)
  await showSpace(ada.page, space.id)
  const { page } = ada

  await treeItem(page, 'Draft').focus()
  await page.keyboard.press('F2')
  const input = page.getByRole('textbox', { name: /rename/i })
  await input.fill('Final')
  await input.press('Enter')
  await expect(treeItem(page, 'Final')).toBeVisible()
  await expect.poll(async () => titles(await childrenOf(ada.api, space.id))).toEqual(['Final'])

  await treeItem(page, 'Final').hover()
  await treeItem(page, 'Final').getByTestId('tree-item-menu').click()
  await page.getByRole('menuitem', { name: 'Duplicate', exact: true }).click()
  await expect.poll(async () => (await childrenOf(ada.api, space.id)).length).toBe(2)

  await treeItem(page, 'Final').focus()
  await page.keyboard.press('Delete')
  await expect(treeItem(page, 'Final')).toHaveCount(0)
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(treeItem(page, 'Final')).toBeVisible()
  await expect.poll(async () => titles(await childrenOf(ada.api, space.id))).toContain('Final')
})

test('moves pages by drag and drop, by keyboard and with the move dialog', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Move'))
  for (const title of ['Alpha', 'Beta', 'Gamma']) await ada.api.createPage(space.id, title)
  await reloadApp(ada.page)
  await showSpace(ada.page, space.id)
  const { page } = ada
  await expect(treeItem(page, 'Gamma')).toBeVisible()

  // Into another page: Gamma becomes a sub-page of Alpha.
  await drag(page, 'Gamma', 'Alpha', 'inside')
  await expect.poll(async () => titles(await childrenOf(ada.api, space.id))).toEqual(['Alpha', 'Beta'])
  const alpha = (await childrenOf(ada.api, space.id))[0]!
  expect(titles(await childrenOf(ada.api, space.id, alpha.id))).toEqual(['Gamma'])
  await expect(treeItem(page, 'Alpha')).toHaveAttribute('aria-expanded', 'true')
  await expect(treeItem(page, 'Gamma')).toHaveAttribute('aria-level', '2')

  // Reordering: Beta before Alpha.
  await drag(page, 'Beta', 'Alpha', 'before')
  await expect.poll(async () => titles(await childrenOf(ada.api, space.id))).toEqual(['Beta', 'Alpha'])

  // Keyboard: Alt+Shift+Left moves Gamma out of Alpha, right after it.
  await treeItem(page, 'Gamma').focus()
  await page.keyboard.press('Alt+Shift+ArrowLeft')
  await expect.poll(async () => titles(await childrenOf(ada.api, space.id))).toEqual(['Beta', 'Alpha', 'Gamma'])
  await expect(treeItem(page, 'Gamma')).toBeFocused()
  await page.keyboard.press('Alt+Shift+ArrowUp')
  await expect.poll(async () => titles(await childrenOf(ada.api, space.id))).toEqual(['Beta', 'Gamma', 'Alpha'])

  // Move dialog with search.
  await treeItem(page, 'Beta').hover()
  await treeItem(page, 'Beta').getByTestId('tree-item-menu').click()
  await page.getByRole('menuitem', { name: 'Move to…' }).click()
  const dialog = page.getByTestId('move-dialog')
  await dialog.getByTestId('move-search').fill('Alpha')
  // Choosing a target moves the page at once.
  await dialog.getByTestId('move-target').filter({ hasText: 'Alpha' }).first().click()
  await expect(dialog).toBeHidden()
  await expect.poll(async () => titles(await childrenOf(ada.api, space.id))).toEqual(['Gamma', 'Alpha'])
  expect(titles(await childrenOf(ada.api, space.id, alpha.id))).toEqual(['Beta'])
})

test('a page that is being moved stays where it was put while somebody else changes the same level', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page, api } = ada
  const space = await api.createSpace(unique('Busy'))
  const item = (title: string) => spaceSection(page, space.id).getByRole('treeitem', { name: title, exact: true })
  const alpha = await api.createPage(space.id, 'Alpha')
  await api.createPage(space.id, 'Gamma', { parentId: alpha.id })
  await reloadApp(page)
  await showSpace(page, space.id)
  await item('Alpha').focus()
  await page.keyboard.press('ArrowRight')
  await item('Gamma').focus()
  // The move takes its time, and a new page arrives at its target before the server knows of it.
  await page.route('**/api/v1/pages/*/move', async (route) => {
    await api.createPage(space.id, 'Delta')
    await new Promise((resolve) => setTimeout(resolve, 1500))
    await route.continue()
  })
  await page.evaluate(() => {
    const seen = { gone: 0, unfocused: 0 }
    Object.assign(window, { seen })
    const id = document.activeElement?.getAttribute('data-node-id')
    const look = () => {
      const row = document.querySelector(`[data-node-id="${id}"]`)
      if (!row) seen.gone++
      else if (document.activeElement !== row) seen.unfocused++
      requestAnimationFrame(look)
    }
    look()
  })
  await page.keyboard.press('Alt+Shift+ArrowLeft')
  await expect(item('Gamma')).toHaveAttribute('aria-level', '1')
  await expect(item('Delta')).toBeVisible()
  await expect.poll(async () => titles(await childrenOf(api, space.id))).toEqual(['Alpha', 'Gamma', 'Delta'])
  await expect(item('Gamma')).toBeFocused()
  expect(await page.evaluate(() => Reflect.get(window, 'seen'))).toMatchObject({ gone: 0 })
})

test('a drop lands on the row under the pointer, also when rows have moved during the drag', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page, api } = ada
  const space = await api.createSpace(unique('Shift'))
  const row = (title: string) => spaceSection(page, space.id).getByRole('treeitem', { name: title, exact: true })
  const pages = new Map<string, string>()
  for (const title of ['One', 'Two', 'Three', 'Four']) pages.set(title, (await api.createPage(space.id, title)).id)
  await reloadApp(page)
  await showSpace(page, space.id)
  const source = (await row('Four').boundingBox())!
  await page.mouse.move(source.x + 40, source.y + 15)
  await page.mouse.down()
  await page.mouse.move(source.x + 40, source.y - 5, { steps: 4 })
  // Somebody else puts two pages at the top, so every row goes down by two.
  for (const title of ['New 1', 'New 2'])
    await api.call('POST', '/pages', { spaceId: space.id, title, before: pages.get('One') })
  await expect(row('New 2')).toBeVisible()
  const target = (await row('One').boundingBox())!
  await page.mouse.move(target.x + 60, target.y + 15, { steps: 8 })
  await expect(row('One')).toHaveAttribute('data-drop', 'inside')
  await page.mouse.up()
  await expect.poll(async () => titles(await childrenOf(api, space.id, pages.get('One')))).toEqual(['Four'])
})

test('a quick jump of the mouse shows and hits the row it ends on', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page, api } = ada
  const space = await api.createSpace(unique('Jump'))
  const pages = new Map<string, string>()
  for (const title of ['Ant', 'Bee', 'Cat', 'Dog']) pages.set(title, (await api.createPage(space.id, title)).id)
  await reloadApp(page)
  await showSpace(page, space.id)
  const row = (title: string) => spaceSection(page, space.id).getByRole('treeitem', { name: title, exact: true })
  const source = (await row('Dog').boundingBox())!
  await page.mouse.move(source.x + 40, source.y + 15)
  await page.mouse.down()
  await page.mouse.move(source.x + 40, source.y + 5, { steps: 3 })
  // One single move to each row: slow computers join many movements of the mouse into one.
  for (const title of ['Bee', 'Cat', 'Ant']) {
    const target = (await row(title).boundingBox())!
    await page.mouse.move(target.x + 60, target.y + target.height / 2)
    await expect(row(title)).toHaveAttribute('data-drop', 'inside')
  }
  await page.mouse.up()
  await expect.poll(async () => titles(await childrenOf(api, space.id, pages.get('Ant')))).toEqual(['Dog'])
})

test('shows changes made elsewhere without reloading', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Live'))
  await reloadApp(ada.page)
  await showSpace(ada.page, space.id)
  await ada.api.createPage(space.id, 'Arrived live')
  await expect(treeItem(ada.page, 'Arrived live')).toBeVisible()
})

test('creates a page in the space that is open', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Here'))
  await ada.page.goto(`/s/${space.id}`)
  await ada.page.getByTestId('new-page-here').click()
  await expect(ada.page.getByTestId('page-title')).toBeFocused()
  await expect.poll(async () => (await childrenOf(ada.api, space.id)).length).toBe(1)
})

test('opens the menu of a page with a right click and with the keyboard', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Menu'))
  await ada.api.createPage(space.id, 'With a menu')
  const { page } = ada
  await reloadApp(page)
  await showSpace(page, space.id)
  await treeItem(page, 'With a menu').click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menuitem')).toHaveCount(0)
  await treeItem(page, 'With a menu').focus()
  await page.keyboard.press('Shift+F10')
  await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible()
})

test('loads the pages of all spaces together, each once, and follows changes in each of them', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  const spaces: { id: string }[] = []
  for (let i = 0; i < 8; i++) {
    const space = await ada.api.createSpace(unique(`Many ${i}`))
    await ada.api.createPage(space.id, `First of ${i}`)
    spaces.push(space)
  }
  // The news of these pages have arrived, so they belong to the time before the app is opened again.
  const newest = spaces.at(-1)!
  await showSpace(page, newest.id)
  await expect(spaceSection(page, newest.id).getByRole('treeitem')).toHaveCount(1)
  await page.waitForTimeout(200)
  // Other tests change their own spaces at the same time, which loads those again: only requests with these count.
  const requests: string[][] = []
  page.on('request', (request) => {
    const { pathname, searchParams } = new URL(request.url())
    const mine = (searchParams.get('spaceIds') ?? '').split(',').filter((id) => spaces.some((space) => space.id === id))
    if (pathname.endsWith('/tree') && mine.length > 0) requests.push(mine)
  })
  await reloadApp(page)
  // Nothing is drawn before all of it is there, so no row moves.
  await expect(page.locator('[data-testid="space-section"]').first()).toBeAttached()
  await expect(page.locator('.tp-tree-skeleton')).toHaveCount(0)
  // One request asks for up to 100 spaces, and other tests have made spaces too: these eight may be on two requests.
  expect(requests.length).toBeLessThanOrEqual(2)
  expect(requests.flat().sort()).toEqual(spaces.map((space) => space.id).sort())

  // A change in one space loads only that space again.
  const last = spaces.at(-1)!
  await showSpace(page, last.id)
  await expect(spaceSection(page, last.id).getByRole('treeitem')).toHaveCount(1)
  requests.length = 0
  await ada.api.createPage(last.id, 'Came later')
  await expect(spaceSection(page, last.id).getByRole('treeitem', { name: 'Came later' })).toBeVisible()
  expect(requests).toEqual([[last.id]])
})

test('Enter in the move dialog waits for the places that match, and never takes another one', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  await ada.api.createSpace(unique('AAA'))
  const space = await ada.api.createSpace(unique('Moving'))
  const target = await ada.api.createPage(space.id, unique('Destination'))
  const { id } = await ada.api.createPage(space.id, 'Moving page')
  await page.goto(`/p/${id}`)
  await page.getByTestId('page-more').click()
  await page.getByRole('menuitem', { name: 'Move to…' }).click()
  const dialog = page.getByTestId('move-dialog')
  await expect(dialog.getByTestId('move-search')).toBeFocused()
  await expect(dialog.getByTestId('move-target').first()).toBeVisible()
  const slow = await holdRequests(page, '**/api/v1/search/titles*', 'GET')
  await page.keyboard.type(target.title)
  await page.keyboard.press('Enter')
  await slow.arrived()
  // The key is not lost and does nothing yet.
  await expect(dialog.getByTestId('move-search')).toBeVisible()
  slow.release()
  await expect(dialog.getByTestId('move-search')).toBeHidden()
  await expect.poll(async () => titles(await childrenOf(ada.api, space.id, target.id))).toEqual(['Moving page'])
})

test('a new page that arrives late takes nobody away from where they write', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  const space = await ada.api.createSpace(unique('Late'))
  const here = await ada.api.createPage(space.id, unique('Here'), { markdown: 'Text' })
  const other = await ada.api.createPage(space.id, unique('Other'), { markdown: 'Text' })
  await openPage(ada, here.id)
  const slow = await holdRequests(page, '**/api/v1/pages', 'POST')
  await spaceSection(page, space.id).getByTestId('new-page').click()
  await slow.arrived()
  await treeItem(page, other.title).click()
  await expect(page.getByTestId('page-title')).toHaveValue(other.title)
  await expect(page.locator('[data-testid="page-editor"][data-synced="true"]')).toBeVisible()
  await caretAtEnd(page, 0)
  await page.keyboard.type(' a sentence')
  slow.release()
  const message = page.getByRole('alert').filter({ hasText: 'New page created' })
  await expect(message).toBeVisible()
  await page.keyboard.type(' written meanwhile')
  await expect.poll(() => blockTexts(page)).toEqual(['Text a sentence written meanwhile'])
  expect(page.url()).toContain(other.id)
  await message.getByRole('button', { name: 'Open' }).click()
  await expect(page).not.toHaveURL(new RegExp(other.id))
  await expect(page.getByTestId('page-title')).toHaveValue('')
})

test('leaving the name of a page without a change keeps the name somebody else has given it', async ({ as }) => {
  const [ada, ben] = [await as('Ada Admin'), await as('Ben Editor')]
  const { page } = ada
  const space = await ada.api.createSpace(unique('Names'), [
    { subject: { kind: 'user', id: ben.userId }, role: 'edit' },
  ])
  const old = unique('Before')
  const { id } = await ada.api.createPage(space.id, old)
  const next = unique('Other')
  await ada.api.createPage(space.id, next)
  await reloadApp(page)
  await showSpace(page, space.id)
  const changes: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'PATCH') changes.push(request.url())
  })
  await treeItem(page, old).focus()
  await page.keyboard.press('F2')
  const field = page.getByRole('textbox', { name: /rename/i })
  await expect(field).toBeFocused()
  const renamed = page.waitForResponse((response) => response.url().includes('/tree'))
  await ben.api.call('PATCH', `/pages/${id}`, { title: 'Named by Ben' })
  await renamed
  await page.locator('main').click()
  await expect(field).toHaveCount(0)
  await expect(treeItem(page, 'Named by Ben')).toBeVisible()
  expect(changes).toEqual([])
})

test('a double click creates, duplicates, names and deletes once', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  const space = await ada.api.createSpace(unique('Twice'))
  await page.goto(`/s/${space.id}`)
  await showSpace(page, space.id)
  const sent: string[] = []
  page.on('request', (request) => {
    if (['POST', 'DELETE'].includes(request.method()))
      sent.push(
        `${request.method()} ${new URL(request.url()).pathname.replace('/api/v1', '').replace(/[0-9a-f-]{36}/, 'id')}`,
      )
  })
  const once = async (request: string, act: () => Promise<unknown>) => {
    sent.length = 0
    const answered = page.waitForResponse((response) => response.request().method() === request.split(' ')[0])
    await act()
    await answered
    // A second one would have left with the same click.
    expect(sent.filter((one) => one === request)).toEqual([request])
  }
  await once('POST /pages', () => spaceSection(page, space.id).getByTestId('new-page').dblclick())
  await expect(page.getByTestId('page-title')).toBeVisible()

  const { id } = await ada.api.createPage(space.id, 'Original', { markdown: 'Text' })
  await openPage(ada, id)
  await page.getByTestId('page-more').click()
  await once('POST /pages/id/duplicate', () =>
    page.getByRole('menuitem', { name: 'Duplicate', exact: true }).dblclick({ delay: 20 }),
  )

  await openPage(ada, id)
  await page.getByTestId('open-versions').click()
  await page.getByTestId('versions-name-current').click()
  await page.getByTestId('version-name-input').fill('Approved')
  await once('POST /pages/id/versions', () => page.getByTestId('version-name-save').dblclick())

  await openPage(ada, id)
  await page.getByTestId('page-more').click()
  await once('DELETE /pages/id', () => page.getByRole('menuitem', { name: 'Move to trash' }).dblclick({ delay: 20 }))
  expect(titles(await childrenOf(ada.api, space.id)).sort()).toEqual(['', 'Original (copy)'])
  await expect(page.getByText(/no longer exists/)).toHaveCount(0)
})
