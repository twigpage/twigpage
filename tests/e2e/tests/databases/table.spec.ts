import { expect, test, unique } from '../../support/fixtures.ts'
import {
  addRow,
  call,
  cellAt,
  createDatabase,
  type Db,
  importCsv,
  openDatabase,
  openRowOf,
  option,
  prop,
  rowOf,
} from './support.ts'

// Columns of the standard database: 0 title, 1 Status, 2 Priority, 3 Tags, 4 Owner, 5 Due, 6 Estimate, 7 Done, 8 Link,
// 9 Notes.

/** Sends clipboard text to the table the way a browser does on Ctrl+V, without the system clipboard. */
async function paste(page: import('@playwright/test').Page, text: string) {
  await page.getByTestId('table').evaluate((grid, value) => {
    const data = new DataTransfer()
    data.setData('text/plain', value)
    grid.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, text)
}

async function copy(page: import('@playwright/test').Page): Promise<string> {
  return page.getByTestId('table').evaluate((grid) => {
    const data = new DataTransfer()
    grid.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }))
    return data.getData('text/plain')
  })
}

async function rowValues(who: Parameters<typeof call>[0], db: Db, title: string) {
  const result = await call<{ rows: { title: string; properties: Record<string, unknown> }[] }>(
    who,
    'POST',
    `/databases/${db.id}/query`,
    { limit: 100 },
  )
  return result.rows.find((r) => r.title === title)?.properties ?? {}
}

test('edits cells with the keyboard and the mouse', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Table'))
  const db = await createDatabase(ada, space.id, 'Cells')
  await addRow(ada, space.id, db, 'First')
  await addRow(ada, space.id, db, 'Second')
  const { page } = ada
  await openDatabase(page, db)

  // Text: select the cell, type to replace, Enter saves and moves down like a spreadsheet.
  await cellAt(page, 'First', 9).click()
  await page.keyboard.type('Hello there')
  await page.keyboard.press('Enter')
  await expect(cellAt(page, 'First', 9)).toHaveText('Hello there')

  // Number with a German decimal comma.
  await cellAt(page, 'First', 6).click()
  await page.keyboard.type('1,5')
  await page.keyboard.press('Enter')
  await expect(cellAt(page, 'First', 6)).toHaveText('1.5')

  // Select: open the editor, pick an option.
  await cellAt(page, 'First', 2).click()
  await page.keyboard.press('Enter')
  await page.getByRole('option', { name: 'High' }).click()
  await expect(cellAt(page, 'First', 2)).toHaveText('High')

  // Multi-select: add two, remove one; a new option is created from the search.
  await cellAt(page, 'Second', 3).click()
  await page.keyboard.press('Enter')
  await page.getByRole('option', { name: 'Frontend' }).click()
  await page.getByRole('option', { name: 'Docs' }).click()
  await page.getByTestId('option-search').fill('Infra')
  await page.getByTestId('create-option').click()
  await page.getByRole('option', { name: 'Docs' }).click()
  await page.keyboard.press('Escape')
  await expect(cellAt(page, 'Second', 3)).toContainText('Frontend')
  await expect(cellAt(page, 'Second', 3)).toContainText('Infra')
  await expect(cellAt(page, 'Second', 3)).not.toContainText('Docs')

  // Checkbox toggles with one click.
  await cellAt(page, 'Second', 7).click()
  await expect.poll(async () => (await rowValues(ada, db, 'Second'))[prop(db, 'Done').id]).toBe(true)

  // Arrows move the cursor; Delete clears.
  await cellAt(page, 'First', 9).click()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Delete')
  await expect(cellAt(page, 'First', 9)).toHaveText('')

  // Everything above was saved on the server.
  const first = await rowValues(ada, db, 'First')
  expect(first[prop(db, 'Estimate').id]).toBe(1.5)
  expect(first[prop(db, 'Priority').id]).toBe(option(db, 'Priority', 'High'))
  expect(first[prop(db, 'Notes').id] ?? null).toBeNull()
})

test('copies and pastes ranges, creating rows and parsing values', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Paste'))
  const db = await createDatabase(ada, space.id, 'Paste')
  await addRow(ada, space.id, db, 'One', { Priority: option(db, 'Priority', 'Low'), Estimate: 2 })
  await addRow(ada, space.id, db, 'Two', { Priority: option(db, 'Priority', 'High'), Estimate: 3 })
  const { page } = ada
  await openDatabase(page, db)

  // Copy Priority and Tags of both rows (shift-click extends the range).
  await cellAt(page, 'One', 2).click()
  await cellAt(page, 'Two', 2).click({ modifiers: ['Shift'] })
  expect(await copy(page)).toBe('Low\nHigh')

  // Paste a block of numbers and checkbox words from the Estimate cell of the first row: it fills down and right.
  await cellAt(page, 'One', 6).click()
  await paste(page, '7\tyes\n8,5\tno')
  await expect(cellAt(page, 'One', 6)).toHaveText('7')
  await expect(cellAt(page, 'Two', 6)).toHaveText('8.5')
  await expect.poll(async () => (await rowValues(ada, db, 'One'))[prop(db, 'Done').id]).toBe(true)
  expect((await rowValues(ada, db, 'Two'))[prop(db, 'Estimate').id]).toBe(8.5)

  // A single value fills the whole selection; an unknown option name becomes a new option.
  await cellAt(page, 'One', 2).click()
  await cellAt(page, 'Two', 2).click({ modifiers: ['Shift'] })
  await paste(page, 'Someday')
  await expect(cellAt(page, 'One', 2)).toHaveText('Someday')
  await expect(cellAt(page, 'Two', 2)).toHaveText('Someday')
})

test('adds rows, shows counts and deletes selected rows', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Rows'))
  const db = await createDatabase(ada, space.id, 'Rows')
  for (const title of ['A', 'B', 'C']) await addRow(ada, space.id, db, title)
  const { page } = ada
  await openDatabase(page, db)
  await expect(page.getByTestId('table-footer')).toContainText('3 rows')

  // "New" at the bottom adds a row and puts the cursor into its title, like a spreadsheet.
  await page.getByTestId('add-row').click()
  await page.getByTestId('cell-input').fill('Fresh')
  await page.keyboard.press('Enter')
  await expect(cellAt(page, 'Fresh', 0)).toBeVisible()
  await expect(page.getByTestId('table-footer')).toContainText('4 rows')

  // "New" in the toolbar opens the new row at once, with the cursor in its title.
  await page.getByTestId('new-row').click()
  await expect(page.locator('.tp-peek-title textarea')).toBeFocused()
  await page.keyboard.type('From toolbar')
  await page.getByTestId('peek-close').click()
  await expect(cellAt(page, 'From toolbar', 0)).toBeVisible()

  // Select two rows, delete them in one go.
  for (const title of ['A', 'B']) {
    await cellAt(page, title, 0).hover()
    await rowOf(page, title).getByRole('checkbox').check()
  }
  await expect(page.getByTestId('bulk-bar')).toContainText('2 selected')
  await page.getByTestId('bulk-delete').click()
  await page.getByTestId('confirm').click()
  await expect(page.getByTestId('row')).toHaveCount(3)
})

test('opens rows in the side panel with previous and next, and shows their properties on the row page', async ({
  as,
}) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Peek'))
  const db = await createDatabase(ada, space.id, 'Peek')
  await addRow(ada, space.id, db, 'Alpha', { Priority: option(db, 'Priority', 'High') })
  await addRow(ada, space.id, db, 'Beta')
  const { page } = ada
  await openDatabase(page, db)
  await openRowOf(page, 'Alpha')
  const peek = page.getByTestId('peek-content')
  await expect(peek.getByTestId('row-properties')).toContainText('High')
  await page.getByTestId('peek-next').click()
  await expect(peek.getByRole('textbox').first()).toHaveValue('Beta')
  await page.getByTestId('peek-full').click()
  await expect(page).toHaveURL(/\/p\//)
  await expect(page.getByTestId('row-properties')).toBeVisible()
  await expect(page.getByTestId('row-property')).toHaveCount(db.properties.length)
})

test('shows the rows of a long table at once after a jump', async ({ as }) => {
  test.setTimeout(240_000)
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Jump'))
  const db = await createDatabase(ada, space.id, 'Jump')
  const lines = Array.from({ length: 3000 }, (_, i) => `Line ${String(i + 1).padStart(4, '0')},${i}`)
  await importCsv(ada, db, `Title,Estimate\n${lines.join('\n')}\n`)
  const { page } = ada
  await openDatabase(page, db)
  await expect(cellAt(page, 'Line 0001', 0)).toBeVisible()
  const scroller = page.locator('.tp-table-scroll')

  // Dragging the scrollbar asks for rows far from the loaded ones. They are loaded there, not page by page.
  for (const [part, line] of [
    [1, 'Line 3000'],
    [0.5, 'Line 1500'],
  ] as const) {
    const waited = await scroller.evaluate(async (element, share) => {
      element.scrollTop = (element.scrollHeight - element.clientHeight) * share
      const start = performance.now()
      const frame = () => new Promise(requestAnimationFrame)
      await frame()
      await frame()
      while (document.querySelector('.tp-tr-placeholder') && performance.now() - start < 10_000) await frame()
      return performance.now() - start
    }, part)
    await expect(cellAt(page, line, 0)).toBeVisible()
    expect(waited).toBeLessThan(1500)
  }
})

test('shows a range of dates in full, and what does not fit a narrow column on hover', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Fit'))
  const db = await createDatabase(ada, space.id, 'Fit')
  await addRow(ada, space.id, db, 'Wide', {
    Due: { start: '2030-01-05', end: '2030-01-20' },
    Tags: ['Frontend', 'Backend', 'Docs'].map((name) => option(db, 'Tags', name)),
    Owner: [ada.userId],
  })
  const { page } = ada
  await openDatabase(page, db)
  const cutOff = (cell: ReturnType<typeof cellAt>) =>
    cell.evaluate((el) => [el, ...el.querySelectorAll('*')].some((part) => part.scrollWidth > part.clientWidth))

  // The width a column starts with holds a range of two dates and a person with their name.
  for (const col of [4, 5]) {
    const cell = cellAt(page, 'Wide', col)
    await expect(cell).toBeVisible()
    expect(await cutOff(cell), `column ${col}`).toBe(false)
    await cell.hover()
    await expect(cell).not.toHaveAttribute('title', /./)
  }
  await expect(cellAt(page, 'Wide', 5)).toContainText('→')

  // Made narrow, the cells cut their values: the whole value is the tooltip, and the row of chips fades out.
  const columns = (db.views[0]!.config.columns as { field: string }[]).map((column) => ({
    ...column,
    width: [prop(db, 'Due').id, prop(db, 'Tags').id].includes(column.field) ? 90 : null,
  }))
  await call(ada, 'PATCH', `/views/${db.views[0]!.id}`, { config: { columns } })
  await page.reload()
  await expect(page.getByTestId('database')).toBeVisible()
  const due = cellAt(page, 'Wide', 5)
  await expect.poll(() => cutOff(due)).toBe(true)
  await cellAt(page, 'Wide', 0).hover()
  await due.hover()
  await expect(due).toHaveAttribute('title', /→/)
  const tags = cellAt(page, 'Wide', 3)
  await tags.hover()
  await expect(tags).toHaveAttribute('title', 'Frontend, Backend, Docs')
  expect(await tags.locator('.tp-pills').evaluate((el) => getComputedStyle(el).maskImage)).toContain('gradient')
  // A row of chips that fits is not faded.
  expect(
    await cellAt(page, 'Wide', 4)
      .locator('.tp-pills')
      .evaluate((el) => getComputedStyle(el).maskImage),
  ).toBe('none')
})
