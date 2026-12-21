import type { Locator, Page } from '@playwright/test'
import { expect, test, unique } from '../../support/fixtures.ts'
import { barriers } from '../../support/screen-checks.ts'
import { addRow, call, createDatabase, type Db, openDatabase, option, prop } from './support.ts'

/** Drags with the mouse in small steps, as dnd-kit and the timeline need real pointer movement. */
async function drag(page: Page, from: Locator, to: { x: number; y: number }) {
  const box = (await from.boundingBox())!
  const start = { x: box.x + box.width / 2, y: box.y + Math.min(12, box.height / 2) }
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(start.x + 8, start.y + 8, { steps: 4 })
  await page.mouse.move(to.x, to.y, { steps: 20 })
  await page.mouse.up()
}

const centre = async (target: Locator) => {
  const box = (await target.boundingBox())!
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

async function storedValue(who: Parameters<typeof call>[0], db: Db, rowId: string, name: string) {
  const result = await call<{ row: { properties: Record<string, unknown> } }>(who, 'GET', `/pages/${rowId}/row`)
  return result.row.properties[prop(db, name).id]
}

const day = (offset: number) => {
  const d = new Date()
  d.setDate(d.getDate() + offset)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

test('creates, renames, duplicates, changes and deletes views', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Views'))
  const db = await createDatabase(ada, space.id, 'Views')
  await addRow(ada, space.id, db, 'Something', { Due: { start: day(0), end: null } })
  const { page } = ada
  await openDatabase(page, db)

  for (const [type, testId] of [
    ['board', 'board'],
    ['list', 'list'],
    ['gallery', 'gallery'],
    ['calendar', 'calendar'],
    ['timeline', 'timeline'],
  ] as const) {
    await page.getByTestId('add-view').click()
    await page.getByTestId(`add-view-${type}`).click()
    await expect(page.getByTestId(testId)).toBeVisible()
    await expect(page).toHaveURL(/view=/)
  }
  await expect(page.getByTestId('view-tab')).toHaveCount(6)

  // The active tab's menu: rename, duplicate, change type, delete.
  const active = page.locator('[data-testid="view-tab"][data-active]')
  await active.click()
  await page.getByTestId('view-menu-rename').click()
  await page.getByTestId('view-rename').fill('Schedule')
  await page.keyboard.press('Enter')
  await expect(active).toHaveText('Schedule')

  await active.click()
  await page.getByTestId('view-menu-duplicate').click()
  await expect(page.getByTestId('view-tab')).toHaveCount(7)
  await expect(page.locator('[data-testid="view-tab"][data-active]')).toHaveText('Schedule (copy)')
  // The menu of the other tab closes with a short animation.
  await expect(page.getByTestId('view-menu-type')).toHaveCount(0)

  await page.locator('[data-testid="view-tab"][data-active]').click()
  await page.getByTestId('view-menu-type').hover()
  await page.getByTestId('view-type-table').click()
  await expect(page.getByTestId('table')).toBeVisible()

  await page.locator('[data-testid="view-tab"][data-active]').click()
  await page.getByTestId('view-menu-delete').click()
  await page.getByTestId('confirm').click()
  await expect(page.getByTestId('view-tab')).toHaveCount(6)

  // A click on another tab switches to it and opens nothing: the menu belongs to the tab that is already open.
  const other = page.locator('[data-testid="view-tab"]:not([data-active])').first()
  const otherName = (await other.textContent()) ?? ''
  await other.click()
  await expect(page.locator('[data-testid="view-tab"][data-active]')).toHaveText(otherName)
  await expect(page.getByTestId('view-menu-rename')).toHaveCount(0)

  // Everything is stored: another person sees the same tabs.
  const saved = await call<Db>(ada, 'GET', `/databases/${db.id}`)
  expect(saved.views.map((v) => v.name)).toContain('Schedule')
})

test('moves cards between board columns with the mouse and adds cards to a column', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Board'))
  const db = await createDatabase(ada, space.id, 'Board')
  const card = await addRow(ada, space.id, db, 'Move me', { Status: option(db, 'Status', 'Not started') })
  await addRow(ada, space.id, db, 'Stay', { Status: option(db, 'Status', 'Not started') })
  const view = await call<{ id: string }>(ada, 'POST', `/databases/${db.id}/views`, {
    name: 'Board',
    type: 'board',
    config: { groupBy: prop(db, 'Status').id },
  })
  const { page } = ada
  await openDatabase(page, db, view.id)
  const column = (name: string) =>
    page.locator(`[data-testid="board-column"][data-group="${option(db, 'Status', name)}"]`)
  await expect(column('Not started').getByTestId('column-count')).toHaveText('2')

  await drag(
    page,
    page.locator(`[data-testid="card"][data-row-id="${card.id}"]`),
    await centre(column('Done').locator('.tp-board-cards')),
  )
  await expect(column('Done').getByTestId('card')).toHaveCount(1)
  await expect(column('Not started').getByTestId('column-count')).toHaveText('1')
  await expect.poll(() => storedValue(ada, db, card.id, 'Status')).toBe(option(db, 'Status', 'Done'))

  // Every column has the same buttons; their names say which column they belong to.
  for (const button of ['Move column', 'Group actions', 'New'])
    await expect(column('Done').getByRole('button', { name: `${button} Done`, exact: true })).toBeVisible()
  await call(ada, 'PATCH', `/views/${db.views[0]!.id}`, { config: { groupBy: prop(db, 'Status').id } })
  await page.getByRole('tab', { name: db.views[0]!.name }).click()
  // The board has a button of the same name, and a click on the tab of the shown view opens its menu.
  await expect(page.getByTestId('table')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Group actions Done', exact: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Board' }).click()

  // Quick add in a column sets its value.
  await column('In progress').getByTestId('quick-add').click()
  await page.getByTestId('quick-add-input').fill('Started')
  await page.keyboard.press('Enter')
  await expect(column('In progress').getByTestId('card').filter({ hasText: 'Started' })).toBeVisible()
})

test('places rows on the calendar, creates them on a day and moves them by dragging', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Calendar'))
  const db = await createDatabase(ada, space.id, 'Calendar')
  // Mid-month days, so that the test does not depend on the month boundary.
  const now = new Date()
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  const entry = await addRow(ada, space.id, db, 'Meeting', { Due: { start: `${ym}-10`, end: `${ym}-12` } })
  const view = await call<{ id: string }>(ada, 'POST', `/databases/${db.id}/views`, {
    name: 'Calendar',
    type: 'calendar',
    config: { dateField: prop(db, 'Due').id },
  })
  const { page } = ada
  await openDatabase(page, db, view.id)
  const bar = page.locator(`[data-testid="calendar-entry"][data-row-id="${entry.id}"]`)
  await expect(bar).toBeVisible()

  // Drag the three-day entry by one week: it keeps its length.
  await drag(page, bar, await centre(page.locator(`[data-testid="calendar-day"][data-day="${ym}-17"]`)))
  await expect.poll(() => storedValue(ada, db, entry.id, 'Due')).toEqual({ start: `${ym}-17`, end: `${ym}-19` })

  // A new entry on a day: the row opens at once with that date.
  const target = page.locator(`[data-testid="calendar-day"][data-day="${ym}-20"]`)
  await target.hover()
  await target.getByTestId('calendar-add').click()
  await expect(page.locator('.tp-peek-title textarea')).toBeFocused()
  await page.keyboard.type('Review')
  await page.getByTestId('peek-close').click()
  await expect(
    target.getByTestId('calendar-entry').or(page.getByTestId('calendar-entry').filter({ hasText: 'Review' })),
  ).toBeVisible()
})

test('shows rows on the timeline and changes dates by dragging bars', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Timeline'))
  const db = await createDatabase(ada, space.id, 'Timeline')
  const row = await addRow(ada, space.id, db, 'Phase one', { Due: { start: day(0), end: day(6) } })
  const view = await call<{ id: string }>(ada, 'POST', `/databases/${db.id}/views`, {
    name: 'Timeline',
    type: 'timeline',
    config: { dateField: prop(db, 'Due').id, zoom: 'day' },
  })
  const { page } = ada
  await openDatabase(page, db, view.id)
  await expect(page.getByTestId('today-line')).toBeAttached()
  const bar = page.locator(`[data-testid="timeline-bar"][data-row-id="${row.id}"]`)
  await expect(bar).toBeVisible()
  // Day zoom: 48 pixels a day. Moving by two days keeps the length.
  const box = (await bar.boundingBox())!
  await drag(page, bar, { x: box.x + box.width / 2 + 96, y: box.y + 12 })
  await expect.poll(() => storedValue(ada, db, row.id, 'Due')).toEqual({ start: day(2), end: day(8) })
})

test('shows entries that began long ago in the calendar, and today in the timeline', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Long'))
  const db = await createDatabase(ada, space.id, 'Long')
  await addRow(ada, space.id, db, 'All year', { Due: { start: day(-300), end: day(20) } })
  await addRow(ada, space.id, db, 'Over', { Due: { start: day(-300), end: day(-200) } })
  const open = async (type: string) => {
    const view = await call<{ id: string }>(ada, 'POST', `/databases/${db.id}/views`, {
      name: type,
      type,
      config: { dateField: prop(db, 'Due').id },
    })
    await openDatabase(ada.page, db, view.id)
  }
  await open('calendar')
  await expect(ada.page.getByTestId('calendar').getByText('All year').first()).toBeVisible()
  await expect(ada.page.getByTestId('calendar').getByText('Over')).toHaveCount(0)

  // The old rows make the axis start earlier. Today stays in the middle all the same.
  await open('timeline')
  await expect(ada.page.getByTestId('timeline-bar')).toHaveCount(2)
  await expect(ada.page.getByTestId('today-line')).toBeInViewport()
})

test('filters, sorts and leaves the toolbar without a mouse', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Keys'))
  const db = await createDatabase(ada, space.id, 'Keys')
  await addRow(ada, space.id, db, 'Apple')
  await addRow(ada, space.id, db, 'Banana')
  const { page } = ada
  await openDatabase(page, db)
  await expect(page.getByTestId('row')).toHaveCount(2)

  await page.getByTestId('toolbar-filter').focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menuitem').first()).toBeFocused()
  await page.keyboard.press('Enter')
  // The title is text: the cursor is in the field for what to look for.
  await expect(page.getByTestId('filter-value')).toBeFocused()
  await page.keyboard.type('Ban')
  await expect(page.getByTestId('row')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('filter-value')).toHaveCount(0)

  // What opens from the toolbar takes the focus and gives it back.
  const sort = page.getByTestId('toolbar-sort')
  await sort.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('sort-add')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(sort).toBeFocused()
})

test('fits a phone: lines do not overlap, and tabs and buttons can be reached', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  await page.setViewportSize({ width: 390, height: 844 })
  const space = await ada.api.createSpace(unique('Phone'))
  const db = await createDatabase(ada, space.id, 'Phone')
  for (const title of ['One', 'Two', 'Three'])
    await addRow(ada, space.id, db, title, {
      Status: option(db, 'Status', 'In progress'),
      Tags: [option(db, 'Tags', 'Frontend'), option(db, 'Tags', 'Docs')],
      Owner: [ada.userId],
      Due: { start: day(-1), end: day(3) },
    })
  const columns = ['title', ...['Status', 'Tags', 'Owner', 'Due'].map((name) => prop(db, name).id)]
  const views: Record<string, string> = {}
  for (const type of ['list', 'board', 'gallery', 'calendar', 'timeline'])
    views[type] = (
      await call<{ id: string }>(ada, 'POST', `/databases/${db.id}/views`, {
        name: `A view as ${type}`,
        type,
        config: { columns: columns.map((field) => ({ field })), dateField: prop(db, 'Due').id },
      })
    ).id
  /** Inside the window from left to right, and not only just touching it. */
  const fits = async (target: Locator) => {
    const box = (await target.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
  }

  await openDatabase(page, db, views.list)
  const rows = page.getByTestId('list-row')
  await expect(rows).toHaveCount(3)
  for (let i = 0; i < 3; i++) {
    const box = (await rows.nth(i).boundingBox())!
    const values = (await rows.nth(i).getByText('In progress').boundingBox())!
    const title = (await rows
      .nth(i)
      .getByText(/^(One|Two|Three)$/)
      .boundingBox())!
    expect(values.y).toBeGreaterThanOrEqual(title.y + title.height - 1)
    expect(values.y + values.height).toBeLessThanOrEqual(box.y + box.height)
  }

  for (const type of ['calendar', 'timeline']) {
    await openDatabase(page, db, views[type])
    const open = page.getByRole('tab', { selected: true })
    await expect(open).toHaveText(`A view as ${type}`)
    await fits(open)
    await fits(page.getByTestId('time-settings'))
    await fits(page.getByRole('button', { name: 'Today', exact: true }))
    await fits(page.getByTestId('new-row'))
  }
})

test('keeps the tools in one line beside many views, with symbols instead of words', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  const space = await ada.api.createSpace(unique('Tools'))
  const db = await createDatabase(ada, space.id, 'Tools')
  for (const type of ['board', 'list', 'gallery', 'calendar', 'timeline'])
    await call(ada, 'POST', `/databases/${db.id}/views`, { name: `Everything as ${type}`, type, config: {} })
  const filter = page.getByRole('button', { name: 'Filter', exact: true })
  const tabs = page.getByTestId('view-tabs')
  for (const width of [1024, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    await openDatabase(page, db)
    const tools = (await page.getByTestId('db-toolbar').boundingBox())!
    const views = (await tabs.boundingBox())!
    expect(tools.x).toBeGreaterThanOrEqual(views.x + views.width)
    expect(tools.y).toBeLessThan(views.y + views.height)
    expect(tools.x + tools.width).toBeLessThanOrEqual(width)
  }
  await page.setViewportSize({ width: 1024, height: 800 })
  expect((await filter.boundingBox())!.width).toBeLessThan(50)
  // The last view is reached through its tab, although there is no room for all of them.
  await page.getByRole('tab', { name: 'Everything as timeline' }).click()
  await expect(page.getByRole('tab', { name: 'Everything as timeline' })).toBeInViewport({ ratio: 0.9 })
})

test('every view without rows can be used with the keyboard', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('No rows'))
  const db = await createDatabase(ada, space.id, 'Nothing yet')
  const dateField = prop(db, 'Due').id
  for (const [type, config] of [
    ['board', { groupBy: prop(db, 'Status').id }],
    ['calendar', { dateField }],
    ['timeline', { dateField }],
    ['gallery', {}],
  ] as const) {
    const view = await call<{ id: string }>(ada, 'POST', `/databases/${db.id}/views`, { name: type, type, config })
    await openDatabase(ada.page, db, view.id)
    expect(await barriers(ada.page), type).toEqual([])
  }
})

test('says so when a search finds no rows', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  await page.setViewportSize({ width: 390, height: 844 })
  const space = await ada.api.createSpace(unique('None'))
  const db = await createDatabase(ada, space.id, 'None')
  await addRow(ada, space.id, db, 'Something')
  await openDatabase(page, db)
  await page.getByTestId('toolbar-search').click()
  await page.getByTestId('toolbar-search-input').fill('xqzzy')
  await expect(page.getByTestId('row')).toHaveCount(0)
  await expect(page.locator('.tp-table-empty')).toBeInViewport({ ratio: 1 })
})

test('the buttons of the property list say which property they are for', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Names'))
  const db = await createDatabase(ada, space.id, 'Names')
  await openDatabase(ada.page, db)
  await ada.page.getByTestId('toolbar-properties').click()
  const buttons = ada.page.getByTestId('visible-property').getByRole('button')
  await expect(buttons).toHaveCount(2 * db.properties.length)
  const names = await buttons.evaluateAll((list) => list.map((button) => button.getAttribute('aria-label')))
  expect(new Set(names).size).toBe(names.length)
  expect(names).toContain('Hide: Priority')
})
