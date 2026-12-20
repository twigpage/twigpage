import { expect, type SignedIn, showSpace, test, treeItem, unique } from '../../support/fixtures.ts'
import { holdRequests } from '../../support/requests.ts'
import { addRow, call, cellAt, createDatabase, type Db, openDatabase, option, prop, rowOf } from './support.ts'

/** What somebody types into a database arrives, or stays in sight; and late answers take nobody away from their work. */

const NOTES = 9

async function database(ada: SignedIn, others: SignedIn[] = []) {
  const space = await ada.api.createSpace(
    unique('DB'),
    others.map((one) => ({ subject: { kind: 'user', id: one.userId }, role: 'edit' })),
  )
  const db = await createDatabase(ada, space.id, unique('Rows'))
  const row = await addRow(ada, space.id, db, 'Task', { Status: option(db, 'Status', 'Not started') })
  return { space, db, row }
}

async function typeNote(who: SignedIn, text: string) {
  await cellAt(who.page, 'Task', NOTES).click()
  await who.page.keyboard.press('Enter')
  await expect(who.page.getByTestId('cell-input')).toBeFocused()
  await who.page.keyboard.type(text)
}

const storedValue = async (who: SignedIn, db: Db, row: { id: string }, name: string) =>
  (await call<{ row: { properties: Record<string, unknown> } }>(who, 'GET', `/pages/${row.id}/row`)).row.properties[
    prop(db, name).id
  ]
const noteOf = (who: SignedIn, db: Db, row: { id: string }) => storedValue(who, db, row, 'Notes')

test('a new row that arrives late does not take the cell somebody types in', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { db, row } = await database(ada)
  await openDatabase(ada.page, db)
  const slow = await holdRequests(ada.page, '**/api/v1/pages', 'POST')
  await ada.page.getByTestId('add-row').click()
  await slow.arrived()
  await typeNote(ada, 'Something I write')
  slow.release()
  await expect(ada.page.getByTestId('row')).toHaveCount(2)
  await ada.page.keyboard.type(' while waiting')
  await ada.page.keyboard.press('Enter')
  await expect.poll(() => noteOf(ada, db, row)).toBe('Something I write while waiting')
})

test('a new row that is opened late is only announced', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { db } = await database(ada)
  await openDatabase(ada.page, db)
  const slow = await holdRequests(ada.page, '**/api/v1/pages', 'POST')
  await ada.page.getByTestId('new-row').click()
  await slow.arrived()
  await typeNote(ada, 'Writing')
  slow.release()
  const message = ada.page.getByRole('alert').filter({ hasText: 'New row created' })
  await expect(message).toBeVisible()
  await expect(ada.page.getByTestId('cell-input')).toBeFocused()
  await expect(ada.page.getByTestId('peek-content')).toHaveCount(0)
  await message.getByRole('button', { name: 'Open' }).click()
  await expect(ada.page.getByTestId('page-view')).toHaveAttribute('data-kind', 'page')
})

test('the first letter typed into a cell counts, and so does a text that replaces nothing', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { db, row } = await database(ada)
  await openDatabase(ada.page, db)
  await cellAt(ada.page, 'Task', NOTES).click()
  await ada.page.keyboard.press('x')
  await expect(ada.page.getByTestId('cell-input')).toHaveValue('x')
  await ada.page.keyboard.press('Enter')
  await expect.poll(() => noteOf(ada, db, row)).toBe('x')
})

test('the text in a cell is kept when somebody else moves the row out of the filter', async ({ as }) => {
  const [ada, ben] = [await as('Ada Admin'), await as('Ben Editor')]
  const { db, row } = await database(ada, [ben])
  const status = prop(db, 'Status').id
  const value = option(db, 'Status', 'Not started')
  await call(ada, 'PATCH', `/views/${db.views[0]!.id}`, {
    config: { filter: { kind: 'condition', field: status, operator: 'equals', value } },
  })
  await openDatabase(ada.page, db)
  await typeNote(ada, 'A long')
  const reloaded = ada.page.waitForResponse('**/query')
  await call(ben, 'PATCH', `/pages/${row.id}/properties`, { set: { [status]: option(db, 'Status', 'Done') } })
  await reloaded
  // The row stays until the person is done with it.
  await ada.page.keyboard.type(' note')
  await expect(ada.page.getByTestId('cell-input')).toHaveValue('A long note')
  await ada.page.keyboard.press('Enter')
  await expect.poll(() => noteOf(ada, db, row)).toBe('A long note')
  await expect(rowOf(ada.page, 'Task')).toHaveCount(0)
})

test('the text in a cell is kept with the back button, and a wrong one is offered', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { space, db, row } = await database(ada)
  const before = await ada.api.createPage(space.id, unique('Before'))
  const { page } = ada
  await page.goto(`/p/${before.id}`)
  await showSpace(page, space.id)
  await treeItem(page, db.title).click()
  await typeNote(ada, 'Typed before going back')
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(before.id))
  await expect.poll(() => noteOf(ada, db, row)).toBe('Typed before going back')

  await page.goForward()
  await cellAt(page, 'Task', 6).click()
  await page.keyboard.type('about 12')
  await page.goBack()
  await expect(page.getByTestId('lost-text')).toContainText('about 12')
  expect(await storedValue(ada, db, row, 'Estimate')).toBeFalsy()
})

test('what is typed into a cell while offline is sent later', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { db, row } = await database(ada)
  const { page, context } = ada
  await openDatabase(page, db)
  await typeNote(ada, 'Ten lines of minutes')
  await context.setOffline(true)
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('rows-unsaved')).toBeVisible()
  await expect(cellAt(page, 'Task', NOTES)).toContainText('Ten lines of minutes')
  // A second change of the same row waits behind the first one.
  await cellAt(page, 'Task', 6).click()
  await page.keyboard.type('12')
  await page.keyboard.press('Enter')
  await context.setOffline(false)
  await expect.poll(() => noteOf(ada, db, row), { timeout: 15_000 }).toBe('Ten lines of minutes')
  await expect.poll(() => storedValue(ada, db, row, 'Estimate')).toBe(12)
  await expect(page.getByTestId('rows-unsaved')).toHaveCount(0)
  await expect(cellAt(page, 'Task', NOTES)).toContainText('Ten lines of minutes')
})

test('what the server refuses goes back to what it was, and the typed text can be copied', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { db, row } = await database(ada)
  const { page } = ada
  await call(ada, 'PATCH', `/pages/${row.id}/properties`, { set: { [prop(db, 'Notes').id]: 'Before' } })
  await openDatabase(page, db)
  await page.route('**/api/v1/pages/*/properties', (route) =>
    route.fulfill({ status: 403, json: { error: { code: 'forbidden', message: 'No' } } }),
  )
  await cellAt(page, 'Task', NOTES).click()
  await page.keyboard.type('Refused text')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('lost-text')).toContainText('Refused text')
  await expect(page.getByTestId('copy-lost-text')).toBeVisible()
  await expect(cellAt(page, 'Task', NOTES)).toHaveText('Before')
})

test('the title of a card that cannot be added goes back into its field', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { db } = await database(ada)
  const { page, context } = ada
  const board = await call<{ id: string }>(ada, 'POST', `/databases/${db.id}/views`, {
    name: 'Board',
    type: 'board',
    config: { groupBy: prop(db, 'Status').id },
  })
  await openDatabase(page, db, board.id)
  await page.getByTestId('quick-add').first().click()
  await page.keyboard.type('A card')
  await context.setOffline(true)
  await page.keyboard.press('Enter')
  await expect(page.getByText('The server could not be reached')).toBeVisible()
  await expect(page.getByTestId('quick-add-input')).toHaveValue('A card')
  await context.setOffline(false)
  await page.getByTestId('quick-add-input').press('Enter')
  await expect(page.getByTestId('board-column').first()).toContainText('A card')
})

test('a card title left unfinished on the board stays unsent elsewhere, until it is discarded', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { space, db } = await database(ada)
  const elsewhere = await ada.api.createPage(space.id, unique('Elsewhere'))
  const { page } = ada
  const board = await call<{ id: string }>(ada, 'POST', `/databases/${db.id}/views`, {
    name: 'Board',
    type: 'board',
    config: { groupBy: prop(db, 'Status').id },
  })
  await openDatabase(page, db, board.id)
  await page.getByTestId('quick-add').first().click()
  await page.keyboard.type('Half a card')
  await showSpace(page, space.id)
  await treeItem(page, elsewhere.title).click()
  await expect(page).toHaveURL(new RegExp(elsewhere.id))
  const kept = page.locator('[data-testid="unsent-banner"][data-fate="kept"]')
  await expect(kept).toContainText('unfinished text')
  // Closing the tab would ask.
  expect(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })))).toBe(false)
  await kept.getByTestId('discard-unsent').click()
  await expect(kept).toHaveCount(0)
  await treeItem(page, db.title).click()
  await page.getByRole('tab', { name: 'Board' }).click()
  await expect(page.getByTestId('board-column').first()).toBeVisible()
  await expect(page.getByTestId('quick-add-input')).toHaveCount(0)
})

test('a change on its way when the person signs in again in another tab is sent with the new session', async ({
  as,
}) => {
  const ada = await as('Ada Admin')
  const { db, row } = await database(ada)
  const { page, context } = ada
  await openDatabase(page, db)
  const slow = await holdRequests(page, '**/properties', 'PATCH')
  await typeNote(ada, 'Typed before signing in again')
  await page.keyboard.press('Enter')
  await slow.arrived()
  // The new session has a new security token; the change was made with the old one.
  const tab = await context.newPage()
  const signedIn = new Promise<void>((resolve) =>
    tab.on('framenavigated', (frame) => {
      if (frame === tab.mainFrame() && /\/p\/|\/s\/|\/$/.test(new URL(frame.url()).pathname)) resolve()
    }),
  )
  // The provider knows Ada still and does not ask again.
  await tab.goto(`/api/v1/auth/login?returnTo=${encodeURIComponent(`/p/${db.id}`)}`)
  await signedIn
  await tab.close()
  slow.release()
  await expect.poll(() => noteOf(ada, db, row), { timeout: 15_000 }).toBe('Typed before signing in again')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByTestId('rows-unsaved')).toHaveCount(0)
})

test('a late answer does not close the dialog that was opened after it', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { db } = await database(ada)
  const { page } = ada
  await openDatabase(page, db)
  const slow = await holdRequests(page, '**/properties', 'POST')
  const name = page.getByTestId('property-name')
  await page.getByTestId('add-property').click()
  await name.fill('Cost')
  await page.getByTestId('property-save').click()
  await slow.arrived()
  await page.keyboard.press('Escape')
  await expect(name).toHaveCount(0)
  await page.getByTestId('add-property').click()
  await name.fill('Second')
  slow.release()
  await expect(page.getByTestId('column-header').filter({ hasText: 'Cost' })).toBeVisible()
  await expect(name).toHaveValue('Second')
})

test('columns hidden one after the other stay hidden', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { db } = await database(ada)
  const { page } = ada
  await openDatabase(page, db)
  const slow = await holdRequests(page, '**/api/v1/views/*', 'PATCH')
  await page.getByTestId('toolbar-properties').click()
  const names = ['Priority', 'Tags', 'Owner', 'Due']
  for (const name of names) await page.getByRole('button', { name: `Hide: ${name}`, exact: true }).click()
  await slow.arrived()
  for (const name of names) await expect(page.getByRole('button', { name: `Show: ${name}`, exact: true })).toBeVisible()
  // One after the other: two at once could overtake each other.
  expect(slow.count()).toBe(1)
  slow.release()
  await slow.arrived(names.length)
  const shown = async () => {
    const { views } = await call<Db>(ada, 'GET', `/databases/${db.id}`)
    return (views[0]!.config.columns as { field: string }[]).map((column) => column.field)
  }
  const ids = names.map((name) => prop(db, name).id)
  await expect.poll(async () => (await shown()).filter((id) => ids.includes(id))).toEqual([])
  for (const name of names) await expect(page.getByRole('button', { name: `Show: ${name}`, exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Drag to reorder: Status' })).toBeVisible()
})
