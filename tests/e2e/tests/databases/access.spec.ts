import { expect, test, unique } from '../../support/fixtures.ts'
import { addRow, cellAt, createDatabase, openDatabase, option } from './support.ts'

test('readers see every view and value, without controls to change anything', async ({ as }) => {
  const ada = await as('Ada Admin')
  const cleo = await as('Cleo Reader')
  const space = await ada.api.createSpace(unique('Readers'), [
    { subject: { kind: 'user', id: cleo.userId }, role: 'view' },
  ])
  const db = await createDatabase(ada, space.id, 'Read only')
  const row = await addRow(ada, space.id, db, 'Visible row', {
    Priority: option(db, 'Priority', 'High'),
    Notes: 'Hello',
  })
  const { page } = cleo
  await openDatabase(page, db)
  await expect(cellAt(page, 'Visible row', 2)).toHaveText('High')
  await expect(cellAt(page, 'Visible row', 9)).toHaveText('Hello')
  for (const id of ['new-row', 'add-view', 'add-property', 'add-row', 'select-all'])
    await expect(page.getByTestId(id)).toHaveCount(0)

  // Typing in a cell changes nothing; Enter opens no editor.
  await cellAt(page, 'Visible row', 9).click()
  await page.keyboard.type('x')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('cell-input')).toHaveCount(0)
  await expect(cellAt(page, 'Visible row', 9)).toHaveText('Hello')

  // Personal filters still work for readers; there is nothing to save for everyone.
  await page.getByTestId('toolbar-search').click()
  await page.getByTestId('toolbar-search-input').fill('nothing matches this')
  await expect(page.getByTestId('row')).toHaveCount(0)
  await expect(page.getByTestId('view-save')).toHaveCount(0)

  // The row page shows its values read-only.
  await page.goto(`/p/${row.id}`)
  await expect(page.getByTestId('row-properties')).toContainText('High')
  await expect(page.getByTestId('row-add-property')).toHaveCount(0)
})
