import { expect, test, unique } from '../../support/fixtures.ts'
import { addRow, call, cellAt, createDatabase, type Db, openDatabase, option, prop } from './support.ts'

// Columns: 0 title, 1 Status, 2 Priority, 3 Tags, ... 9 Notes.

test('two people edit the same row: both changes stay and each sees the other live', async ({ as }) => {
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const space = await ada.api.createSpace(unique('Together'), [
    { subject: { kind: 'user', id: ben.userId }, role: 'edit' },
  ])
  const db = await createDatabase(ada, space.id, 'Shared')
  const row = await addRow(ada, space.id, db, 'Shared row')
  await openDatabase(ada.page, db)
  await openDatabase(ben.page, db)

  // Ada types notes while Ben sets the priority of the same row.
  await cellAt(ada.page, 'Shared row', 9).click()
  await ada.page.keyboard.type('Written by Ada')
  await cellAt(ben.page, 'Shared row', 2).click()
  await ben.page.keyboard.press('Enter')
  await ben.page.getByRole('option', { name: 'High' }).click()
  await ben.page.keyboard.press('Escape')
  // Ada's editor stays open with her text while Ben's change arrives.
  await expect(cellAt(ada.page, 'Shared row', 2)).toHaveText('High')
  await expect(ada.page.getByTestId('cell-input')).toHaveValue('Written by Ada')
  await ada.page.keyboard.press('Enter')

  await expect(cellAt(ben.page, 'Shared row', 9)).toHaveText('Written by Ada')
  const saved = await call<{ row: { properties: Record<string, unknown> } }>(ada, 'GET', `/pages/${row.id}/row`)
  expect(saved.row.properties[prop(db, 'Notes').id]).toBe('Written by Ada')
  expect(saved.row.properties[prop(db, 'Priority').id]).toBe(option(db, 'Priority', 'High'))
})

test('two people add different tags to the same multi-select at the same time: both tags stay', async ({ as }) => {
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const space = await ada.api.createSpace(unique('Tags'), [{ subject: { kind: 'user', id: ben.userId }, role: 'edit' }])
  const db = await createDatabase(ada, space.id, 'Tags')
  const row = await addRow(ada, space.id, db, 'Tagged', { Tags: [option(db, 'Tags', 'Docs')] })
  await openDatabase(ada.page, db)
  await openDatabase(ben.page, db)

  // Both open the editor on the same cell, then pick one tag each without seeing the other's choice first.
  await cellAt(ada.page, 'Tagged', 3).click()
  await ada.page.keyboard.press('Enter')
  await cellAt(ben.page, 'Tagged', 3).click()
  await ben.page.keyboard.press('Enter')
  await Promise.all([
    ada.page.getByRole('option', { name: 'Frontend' }).click(),
    ben.page.getByRole('option', { name: 'Backend' }).click(),
  ])
  await ada.page.keyboard.press('Escape')
  await ben.page.keyboard.press('Escape')

  // Multi-value changes are sent as "add" and "remove", so neither overwrites the other.
  for (const page of [ada.page, ben.page])
    for (const tag of ['Docs', 'Frontend', 'Backend']) await expect(cellAt(page, 'Tagged', 3)).toContainText(tag)
  const saved = await call<{ row: { properties: Record<string, string[]> } }>(ada, 'GET', `/pages/${row.id}/row`)
  expect([...saved.row.properties[prop(db, 'Tags').id]!].sort()).toEqual(
    [option(db, 'Tags', 'Backend'), option(db, 'Tags', 'Docs'), option(db, 'Tags', 'Frontend')].sort(),
  )
})

test('shows who changed a value meanwhile in an open editor, and the change log of a row', async ({ as }) => {
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const space = await ada.api.createSpace(unique('Meanwhile'), [
    { subject: { kind: 'user', id: ben.userId }, role: 'edit' },
  ])
  const db = await createDatabase(ada, space.id, 'Meanwhile')
  const row = await addRow(ada, space.id, db, 'Contested', { Notes: 'First' })
  await openDatabase(ada.page, db)
  await cellAt(ada.page, 'Contested', 9).click()
  await ada.page.keyboard.press('Enter')
  await call(ben, 'PATCH', `/pages/${row.id}/properties`, { set: { [prop(db, 'Notes').id]: 'Changed by Ben' } })
  await expect(ada.page.getByTestId('edited-meanwhile')).toContainText('Ben Editor')
  await ada.page.keyboard.press('Escape')

  await ada.page.goto(`/p/${row.id}`)
  await ada.page.getByTestId('row-log-toggle').click()
  await expect(ada.page.getByTestId('change-log')).toContainText('Ben Editor')
})

test('two people change different columns of a shared view at the same time: both changes stay', async ({ as }) => {
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const space = await ada.api.createSpace(unique('View'), [{ subject: { kind: 'user', id: ben.userId }, role: 'edit' }])
  const db = await createDatabase(ada, space.id, 'Shared view')
  await addRow(ada, space.id, db, 'Row')
  await openDatabase(ada.page, db)
  await openDatabase(ben.page, db)
  const hide = async (page: typeof ada.page, name: string) => {
    const header = page.locator(`[data-testid="column-header"][data-field="${prop(db, name).id}"]`)
    await header.getByRole('button').click()
    await page.getByTestId('property-hide').click()
    await expect(header).toHaveCount(0)
  }
  const columns = async () => {
    const { views } = await call<Db>(ada, 'GET', `/databases/${db.id}`)
    const shown = (views[0]!.config.columns as { field: string }[]).map((column) => column.field)
    return db.properties.filter((p) => shown.includes(p.id)).map((p) => p.name)
  }

  // Ada's change is on its way while Ben's is saved.
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await ada.page.route('**/api/v1/views/*', async (route) => {
    await held
    await route.continue()
  })
  await hide(ada.page, 'Priority')
  await hide(ben.page, 'Status')
  await expect.poll(columns).not.toContain('Status')
  release()
  await expect.poll(columns).toEqual(['Tags', 'Owner', 'Due', 'Estimate', 'Done', 'Link', 'Notes'])
})

test('two people add options to the same property: nothing of either is lost', async ({ as }) => {
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const space = await ada.api.createSpace(unique('Options'), [
    { subject: { kind: 'user', id: ben.userId }, role: 'edit' },
  ])
  const db = await createDatabase(ada, space.id, 'Options')
  await addRow(ada, space.id, db, 'Row')
  const priority = prop(db, 'Priority')
  const names = async () =>
    prop(await call<Db>(ada, 'GET', `/databases/${db.id}`), 'Priority')
      .config.options!.map((o) => o.name)
      .sort()
  const addByBen = async (name: string) => {
    const now = prop(await call<Db>(ben, 'GET', `/databases/${db.id}`), 'Priority')
    const options = [...now.config.options!, { id: `${name.toLowerCase()}00`, name, color: 'pink' }]
    await call(ben, 'PATCH', `/databases/${db.id}/properties/${priority.id}`, {
      definition: { type: 'select', config: { options } },
    })
  }
  // Ada's page hears nothing of what Ben does.
  await ada.page.route('**/api/v1/events*', (route) => route.abort())
  await openDatabase(ada.page, db)

  // In a cell.
  await addByBen('Urgent')
  await cellAt(ada.page, 'Row', 2).click()
  await ada.page.keyboard.press('Enter')
  await ada.page.getByTestId('option-search').fill('Someday')
  await ada.page.keyboard.press('Enter')
  await expect(cellAt(ada.page, 'Row', 2)).toContainText('Someday')
  await expect.poll(names).toEqual(['High', 'Low', 'Medium', 'Someday', 'Urgent'])

  // In the settings of the property.
  const header = ada.page.locator(`[data-testid="column-header"][data-field="${priority.id}"]`)
  await header.getByRole('button').click()
  await ada.page.getByTestId('property-edit').click()
  const dialog = ada.page.getByTestId('property-dialog')
  await dialog.getByTestId('new-option').fill('Later')
  await dialog.getByTestId('new-option').press('Enter')
  await addByBen('Now')
  await dialog.getByTestId('property-save').click()
  await expect(dialog.getByTestId('changed-meanwhile')).toBeVisible()
  await expect(dialog.getByText('Now', { exact: true })).toBeVisible()
  await dialog.getByTestId('property-save').click()
  await expect(dialog.getByTestId('property-name')).toHaveCount(0)
  expect(await names()).toEqual(['High', 'Later', 'Low', 'Medium', 'Now', 'Someday', 'Urgent'])
})

test('leaving the name of a view without a change keeps the name somebody else has given it', async ({ as }) => {
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const space = await ada.api.createSpace(unique('Names'), [
    { subject: { kind: 'user', id: ben.userId }, role: 'edit' },
  ])
  const db = await createDatabase(ada, space.id, 'Names')
  await openDatabase(ada.page, db)
  const tab = ada.page.getByTestId('view-tab')
  const name = async () => (await call<Db>(ada, 'GET', `/databases/${db.id}`)).views[0]!.name
  const renameByBen = (to: string) => call(ben, 'PATCH', `/views/${db.views[0]!.id}`, { name: to })

  // Renamed before the field is opened with a double click.
  await renameByBen('From Ben')
  await expect(tab).toHaveText('From Ben')
  await tab.dblclick()
  await expect(ada.page.getByTestId('view-rename')).toHaveValue('From Ben')
  // And again while it is open.
  const heard = ada.page.waitForResponse((answer) => answer.url().endsWith(`/databases/${db.id}`))
  await renameByBen('From Ben again')
  await heard
  await ada.page.keyboard.press('Enter')
  await expect(tab).toHaveText('From Ben again')
  expect(await name()).toBe('From Ben again')

  await tab.dblclick()
  await ada.page.getByTestId('view-rename').fill('From Ada')
  await ada.page.keyboard.press('Enter')
  await expect.poll(name).toBe('From Ada')
})
