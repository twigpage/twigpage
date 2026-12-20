import type { Locator } from '@playwright/test'
import { addressOf, expect, reloadApp, showSpace, spaceSection, test, unique } from '../support/fixtures.ts'
import { createDatabase, openDatabase } from './databases/support.ts'

test('uses a drawer for the sidebar on phones', async ({ as }) => {
  const ben = await as('Ben Editor')
  const { page } = ben
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/settings/profile')
  const account = page.getByTestId('account-menu')
  await expect(account).toBeHidden()
  await page.getByRole('button', { name: 'Open menu' }).click()
  await expect(account).toBeVisible()
  await page.getByTestId('open-search').click()
  // Opening something from the drawer closes it.
  await expect(page.getByTestId('search-input')).toBeFocused()
  await expect(account).toBeHidden()
})

test('renders only the visible rows of a large space', async ({ as }) => {
  test.setTimeout(180_000)
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Large'))
  const count = 400
  for (let start = 0; start < count; start += 20) {
    await Promise.all(
      Array.from({ length: Math.min(20, count - start) }, (_, i) =>
        ada.api.createPage(space.id, `Page ${String(start + i + 1).padStart(4, '0')}`),
      ),
    )
  }
  // Spaces are sorted by age: this one is below, and the end of the list is not the end of the sidebar.
  const below = await ada.api.createSpace(unique('Below'))
  await Promise.all(Array.from({ length: 40 }, (_, i) => ada.api.createPage(below.id, `Below ${i + 1}`)))
  await reloadApp(ada.page)
  await showSpace(ada.page, space.id)
  const rows = spaceSection(ada.page, space.id).getByRole('treeitem')
  // Also far down in the sidebar, the rows in view are those that belong there.
  await expect(spaceSection(ada.page, space.id).locator('[role="treeitem"][aria-posinset="1"]')).toBeInViewport()
  expect(await rows.count()).toBeLessThan(80)
  await expect(rows.first()).toHaveAttribute('aria-setsize', String(count))

  // Keyboard navigation reaches the end; the list scrolls along.
  await rows.first().focus()
  await ada.page.keyboard.press('End')
  // Pages created in parallel have no fixed order, so the last row is found by its position.
  const last = spaceSection(ada.page, space.id).locator(`[role="treeitem"][aria-posinset="${count}"]`)
  await expect(last).toBeFocused()
  await expect(last).toBeInViewport()
})

test('shows notifications completely on a phone', async ({ as }) => {
  const { page } = await as('Ben Editor')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/settings/profile')
  await page.getByRole('button', { name: 'Open menu' }).click()
  await page.getByTestId('open-notifications').click()
  const panel = page.getByTestId('notifications-panel')
  await expect(panel).toBeInViewport({ ratio: 1 })
})

test('puts the middle of a long path into a menu', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Deep'))
  let parentId: string | undefined
  const pages: { id: string; title: string }[] = []
  for (const title of ['One', 'Two', 'Three', 'Four', 'Five']) {
    const page = await ada.api.createPage(space.id, title, { parentId })
    pages.push(page)
    parentId = page.id
  }
  const { page } = ada
  await page.goto(`/p/${pages.at(-1)!.id}`)
  const path = page.getByRole('navigation', { name: 'Breadcrumbs' })
  await expect(path.getByRole('link')).toHaveText([space.name, 'Four'])
  await path.getByRole('button', { name: 'Pages above' }).click()
  await expect(page.getByRole('menuitem')).toHaveText(['One', 'Two', 'Three'])
  await page.getByRole('menuitem', { name: 'Two' }).click()
  await expect(page).toHaveURL(addressOf(pages[1]!.id))
})

test('changes the cover in a narrow window, and shows readers the icon in full colour', async ({ as }) => {
  const ada = await as('Ada Admin')
  const cleo = await as('Cleo Reader')
  const space = await ada.api.createSpace(unique('Cover'), [
    { subject: { kind: 'user', id: cleo.userId }, role: 'view' },
  ])
  const { id } = await ada.api.createPage(space.id, 'With a cover')
  await ada.api.call('PATCH', `/pages/${id}`, { cover: 'gradient:1', icon: '📗' })
  const { page } = ada
  // The icon reaches into the cover, and in a narrow window its row lies over the button.
  await page.setViewportSize({ width: 800, height: 900 })
  await page.goto(`/p/${id}`)
  const cover = page.getByTestId('page-cover')
  const before = await cover.evaluate((e) => getComputedStyle(e).backgroundImage)
  await cover.hover()
  await page.getByRole('button', { name: 'Change cover' }).click()
  await page.getByRole('button', { name: 'Cover 4', exact: true }).click()
  await expect.poll(() => cover.evaluate((e) => getComputedStyle(e).backgroundImage)).not.toBe(before)

  await cleo.page.goto(`/p/${id}`)
  const icon = cleo.page.getByRole('button', { name: 'Change icon' })
  await expect(icon).toBeDisabled()
  const colour = (target: typeof icon) => target.evaluate((e) => getComputedStyle(e).color)
  expect(await colour(icon)).toBe(await colour(cleo.page.locator('body')))
})

test('stays in place when something far down in the sidebar is focused', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Long'))
  await Promise.all(Array.from({ length: 60 }, (_, i) => ada.api.createPage(space.id, `Page ${i + 1}`)))
  await reloadApp(ada.page)
  const section = spaceSection(ada.page, space.id)
  await expect(section.getByRole('treeitem').first()).toBeVisible()
  await section.evaluate((element) => element.scrollIntoView({ block: 'start' }))
  // Only the sidebar scrolls. The app around it once slid up and left an empty strip at the bottom.
  const app = (await ada.page.locator('.tp-app').boundingBox())!
  const sidebar = (await ada.page.locator('.tp-sidebar').boundingBox())!
  expect([app.y, sidebar.y]).toEqual([0, 0])
})

test('the arrow keys walk every entry of the page menu, also in a narrow window', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  const space = await ada.api.createSpace(unique('Menu'))
  const { id } = await ada.api.createPage(space.id, 'Menu')
  const focused = () => page.evaluate(() => (document.activeElement as HTMLElement).textContent)
  for (const width of [1280, 500]) {
    await page.setViewportSize({ width, height: 800 })
    await page.goto(`/p/${id}`)
    await page.getByTestId('page-more').focus()
    await page.keyboard.press('Enter')
    const items = page.getByRole('menuitem')
    await expect(items.first()).toBeFocused()
    // The entries of the editor come with it.
    await expect(items.filter({ hasText: 'Keyboard shortcuts' })).toBeVisible()
    const names = await items.allTextContents()
    expect(names[0]).toBe(width > 600 ? 'Watch changes' : 'Add to favourites')
    const walked = [await focused()]
    for (let i = 1; i < names.length; i++) {
      await page.keyboard.press('ArrowDown')
      walked.push(await focused())
    }
    expect(walked).toEqual(names)
    await page.keyboard.press('Escape')
  }
})

test('menus and lists end at the edge of a low window, and their last entries can be reached', async ({ as }) => {
  // As with 200 % zoom, or on a phone held sideways.
  const ada = await as('Ada Admin', { viewport: { width: 720, height: 360 } })
  const { page } = ada
  const space = await ada.api.createSpace(unique('Low'))
  const { id } = await ada.api.createPage(space.id, 'Menu')
  const db = await createDatabase(ada, space.id, 'Low')
  const last = async (menu: Locator, entry: Locator) => {
    await expect(menu).toBeVisible()
    const box = (await menu.boundingBox())!
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.y + box.height).toBeLessThanOrEqual(360)
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await expect(async () => {
      await page.mouse.wheel(0, 200)
      await expect(entry).toBeInViewport({ ratio: 1, timeout: 500 })
    }).toPass()
  }
  await page.goto(`/p/${id}`)
  await page.getByTestId('page-more').click()
  await last(page.getByRole('menu'), page.getByRole('menuitem', { name: 'Move to trash' }))

  await openDatabase(page, db)
  await page.getByTestId('toolbar-filter').click()
  await last(page.getByRole('menu'), page.getByRole('menuitem', { name: 'Notes' }))
  await page.keyboard.press('Escape')
  await page.getByTestId('toolbar-properties').click()
  await last(
    page.getByRole('dialog').filter({ has: page.getByTestId('visible-property') }),
    page.getByTestId('visible-property').last(),
  )
  await page.keyboard.press('Escape')

  // A menu inside of a menu that scrolls is not cut off by it.
  await page.getByTestId('view-tab').click({ button: 'right' })
  await page.getByTestId('view-menu-type').hover()
  const types = page.getByRole('menu').last()
  await last(types, types.getByRole('menuitem').last())
  await types.getByRole('menuitem').last().click()
  await expect(page.getByTestId('timeline')).toBeVisible()
})

test('Escape closes one dialog, the one on top', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  const space = await ada.api.createSpace(unique('Escape'))
  const { id } = await ada.api.createPage(space.id, 'Escape')
  await page.goto(`/p/${id}`)
  await page.getByTestId('open-share').click()
  const share = page.getByRole('button', { name: 'Copy link' })
  await expect(share).toBeVisible()
  await page.keyboard.press('ControlOrMeta+k')
  await expect(page.getByTestId('search-input')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('search-input')).toBeHidden()
  await expect(share).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(share).toBeHidden()
})
