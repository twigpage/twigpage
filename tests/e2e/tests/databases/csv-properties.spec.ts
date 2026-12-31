import { readFile } from 'node:fs/promises'
import type { Page } from '@playwright/test'
import { expect, shownPageId, test, unique } from '../../support/fixtures.ts'
import { holdRequests } from '../../support/requests.ts'
import { addRow, call, cellAt, createDatabase, type Db, openDatabase, option, prop } from './support.ts'

const CSV = [
  'Title;Amount;Due;Done;Kind;Contact',
  'First import;1,5;2030-01-31;yes;Alpha;one@example.com',
  'Second import;12;31.12.2030;no;Beta;two@example.com',
  'Third import;3;2030-02-01;no;Alpha;three@example.com',
  'Fourth import;4;2030-02-02;yes;Beta;four@example.com',
].join('\n')

/** Opens the tree menu of a page. Focus shows the row's buttons, like hovering, but stays while the tree loads. */
async function openPageMenu(page: Page, pageId: string) {
  const row = page.locator(`[data-testid="tree-item"][data-node-id="${pageId}"]`)
  // Says so if the page is not in the tree at all.
  await expect(row).toBeVisible()
  // After many other tests the sidebar is still loading spaces above the row: the row then moves out of sight, and
  // a menu that is already open is hidden with it. So the menu is opened until it stays.
  // Every step has its own short limit. The button exists only while its row has the focus or the pointer, and a
  // click on a button that is hidden again waits: without a limit it waited until the time of the test was over,
  // nothing was tried again, and the failure did not say where it stood.
  await expect(async () => {
    await page.keyboard.press('Escape')
    await row.focus({ timeout: 2000 })
    await row.getByTestId('tree-item-menu').click({ timeout: 2000 })
    await expect(page.getByTestId('tree-add-database')).toBeVisible({ timeout: 1500 })
  }).toPass({ timeout: 30_000 })
}

test('creates a database from a CSV file with fitting property types', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('CSV'))
  const parent = await ada.api.createPage(space.id, 'Imports')
  const { page } = ada
  await page.goto(`/p/${parent.id}`)
  await openPageMenu(page, parent.id)
  await page.getByTestId('tree-add-database').click()
  await page.getByTestId('new-database-title').fill('Imported')
  await page.locator('[data-testid="new-database"] input[type="file"]').setInputFiles({
    name: 'contacts.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(CSV),
  })
  // Creating, importing and opening take a while on a busy machine. Nothing below reads the page before the app has
  // left the parent, and nothing is read only once that may still be on its way.
  await page.waitForURL((url) => !url.pathname.endsWith(parent.id), { timeout: 30_000 })
  await expect(page.getByTestId('database')).toBeVisible()
  await expect(page.getByTestId('row')).toHaveCount(4, { timeout: 30_000 })
  const id = shownPageId(page)
  expect(id).not.toBe(parent.id)
  await expect
    .poll(async () => {
      const db = await call<Db>(ada, 'GET', `/databases/${id}`)
      return Object.fromEntries(db.properties.map((p) => [p.name, p.type]))
    })
    .toEqual({
      Amount: 'number',
      Due: 'date',
      Done: 'checkbox',
      Kind: 'select',
      Contact: 'email',
    })
  await expect(cellAt(page, 'Second import', 1)).toHaveText('12')
})

test('creates databases from templates', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Templates'))
  const parent = await ada.api.createPage(space.id, 'Team')
  const { page } = ada
  await page.goto(`/p/${parent.id}`)
  await openPageMenu(page, parent.id)
  await page.getByTestId('tree-add-database').click()
  await page.getByTestId('new-database-tasks').click()
  await expect(page.getByTestId('view-tab')).toHaveCount(3)
  await expect(page.getByTestId('column-header')).toHaveCount(5)
})

test('says how an import went whose dialog was closed in the meantime', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Late import'))
  const db = await createDatabase(ada, space.id, 'Patience')
  const { page } = ada
  await openDatabase(page, db)
  const held = await holdRequests(page, '**/api/v1/databases/*/import*', 'POST')
  await page.getByTestId('toolbar-more').click()
  await page.getByTestId('import-csv').click()
  await page.locator('[data-testid="import-dialog"] input[type="file"]').setInputFiles({
    name: 'late.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('Title,Estimate\nGood one,4\nBad one,lots\n'),
  })
  await held.arrived()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('import-dialog')).toBeHidden()
  held.release()
  const message = page.getByRole('alert').filter({ hasText: 'Patience' })
  await expect(message).toContainText('2 rows imported.')
  await expect(message).toContainText('lines of the file: 3')
  await expect(page.getByTestId('row')).toHaveCount(2)
})

test('imports CSV into an existing database, reports problems, and exports the view', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Import'))
  const db = await createDatabase(ada, space.id, 'Existing')
  await addRow(ada, space.id, db, 'Already there', { Estimate: 2 })
  const { page } = ada
  await openDatabase(page, db)
  await page.getByTestId('toolbar-more').click()
  await page.getByTestId('import-csv').click()
  await page.locator('[data-testid="import-dialog"] input[type="file"]').setInputFiles({
    name: 'more.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('Title,Estimate,Comment\nNew one,4,Fine\nBad one,lots,Hmm\n'),
  })
  await expect(page.getByTestId('import-result')).toContainText('2 rows imported')
  await expect(page.getByTestId('import-problems')).toContainText('lots')
  await page.getByTestId('import-done').click()
  await expect(page.getByTestId('row')).toHaveCount(3)
  // The new "Comment" column became a text property and shows in the view, at its far right.
  await page.getByTestId('table').evaluate((grid) => grid.scrollTo({ left: grid.scrollWidth }))
  await expect(page.locator('[data-testid="column-header"]').filter({ hasText: 'Comment' })).toBeVisible()

  await page.getByTestId('toolbar-more').click()
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-csv').click()])
  const text = await readFile((await download.path())!, 'utf8')
  expect(text).toContain('Already there')
  expect(text).toContain('New one')
})

test('reads the letters of files from older spreadsheets, and refuses a file it cannot read', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Letters'))
  const db = await createDatabase(ada, space.id, 'Letters', [{ name: 'Phone', type: 'phone', config: {} }])
  const { page } = ada
  await openDatabase(page, db)
  await page.getByTestId('toolbar-more').click()
  await page.getByTestId('import-csv').click()
  const choose = (buffer: Buffer) =>
    page
      .locator('[data-testid="import-dialog"] input[type="file"]')
      .setInputFiles({ name: 'people.csv', mimeType: 'text/csv', buffer })
  // "Köln" as old DOS programs wrote it.
  await choose(Buffer.concat([Buffer.from('Title\nK'), Buffer.from([0x94]), Buffer.from('ln\n')]))
  await expect(page.getByTestId('import-dialog').getByRole('alert')).toContainText('CSV UTF-8')
  await choose(Buffer.from('Title;Phone\nMüller;+49 30 1234567\n', 'latin1'))
  await expect(page.getByTestId('import-result')).toContainText('1 row imported')
  await expect(page.getByTestId('import-encoding')).toContainText('windows-1252')
  await page.getByTestId('import-done').click()
  await expect(page.getByTestId('row')).toHaveCount(1)
  await expect(cellAt(page, 'Müller', 1)).toHaveText('+49 30 1234567')
})

test('adds, converts with a loss warning, deletes and restores properties', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Props'))
  const db = await createDatabase(ada, space.id, 'Props')
  await addRow(ada, space.id, db, 'Numbers', { Notes: '42' })
  await addRow(ada, space.id, db, 'Words', { Notes: 'not a number' })
  const { page } = ada
  await openDatabase(page, db)

  // Add a property from the table header.
  await page.getByTestId('add-property').click()
  await page.getByTestId('property-name').fill('Budget')
  await page.getByTestId('property-type').click()
  await page.getByRole('option', { name: 'Number' }).click()
  await page.getByTestId('property-save').click()
  await expect(page.locator('[data-testid="column-header"]').filter({ hasText: 'Budget' })).toBeVisible()

  // Turn Notes into a number: one value cannot be converted, so the dialog asks first.
  await page
    .locator(`[data-testid="column-header"][data-field="${prop(db, 'Notes').id}"]`)
    .getByRole('button')
    .click()
  await page.getByTestId('property-edit').click()
  await page.getByTestId('property-type').click()
  await page.getByRole('option', { name: 'Number' }).click()
  await expect(page.getByTestId('conversion-preview')).toContainText('1 of 2')
  await expect(page.getByTestId('property-save')).toBeDisabled()
  await page.getByTestId('confirm-loss').check()
  await page.getByTestId('property-save').click()
  await expect(cellAt(page, 'Numbers', 9)).toHaveText('42')
  await expect(cellAt(page, 'Words', 9)).toHaveText('')

  // Delete Priority, then restore it with its values from "Manage properties".
  await addRow(ada, space.id, db, 'Prioritised', { Priority: option(db, 'Priority', 'High') })
  await page
    .locator(`[data-testid="column-header"][data-field="${prop(db, 'Priority').id}"]`)
    .getByRole('button')
    .click()
  await page.getByTestId('property-delete').click()
  await page.getByTestId('confirm').click()
  await expect(page.locator(`[data-testid="column-header"][data-field="${prop(db, 'Priority').id}"]`)).toHaveCount(0)
  await page.getByTestId('toolbar-more').click()
  await page.getByTestId('manage-properties').click()
  await page.getByTestId('deleted-property').filter({ hasText: 'Priority' }).getByTestId('restore-property').click()
  await expect(page.getByTestId('manage-property').filter({ hasText: 'Priority' })).toBeVisible()
  const restored = await call<{ rows: { title: string; properties: Record<string, unknown> }[] }>(
    ada,
    'POST',
    `/databases/${db.id}/query`,
    { limit: 10 },
  )
  expect(restored.rows.find((r) => r.title === 'Prioritised')?.properties[prop(db, 'Priority').id]).toBe(
    option(db, 'Priority', 'High'),
  )
})
