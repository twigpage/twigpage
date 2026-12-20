import { expect, test, unique } from '../../support/fixtures.ts'
import { addRow, call, createDatabase, type Db, openDatabase, option, prop, rowOf } from './support.ts'

async function seed(who: Parameters<typeof call>[0], spaceId: string) {
  const db = await createDatabase(who, spaceId, 'Filtered')
  await addRow(who, spaceId, db, 'Urgent fix', {
    Priority: option(db, 'Priority', 'High'),
    Status: option(db, 'Status', 'In progress'),
    Estimate: 5,
  })
  await addRow(who, spaceId, db, 'Small cleanup', {
    Priority: option(db, 'Priority', 'Low'),
    Status: option(db, 'Status', 'Done'),
    Estimate: 1,
  })
  await addRow(who, spaceId, db, 'Big rewrite', {
    Priority: option(db, 'Priority', 'High'),
    Status: option(db, 'Status', 'Not started'),
    Estimate: 13,
  })
  return db
}

test('filters with chips for oneself, then saves the filter for everyone', async ({ as }) => {
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const space = await ada.api.createSpace(unique('Filters'), [
    { subject: { kind: 'user', id: ben.userId }, role: 'edit' },
  ])
  const db = await seed(ada, space.id)
  const { page } = ada
  await openDatabase(page, db)
  await expect(page.getByTestId('row')).toHaveCount(3)

  // Filter → Priority → High.
  await page.getByTestId('toolbar-filter').click()
  await page.getByRole('menuitem', { name: 'Priority' }).click()
  await page.getByTestId('filter-value').click()
  await page.getByRole('option', { name: 'High' }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('row')).toHaveCount(2)
  await expect(page.getByTestId('filter-chip')).toContainText('High')
  await expect(page.getByTestId('unsaved-view')).toBeVisible()

  // Nobody else sees the personal filter yet.
  await openDatabase(ben.page, db)
  await expect(ben.page.getByTestId('row')).toHaveCount(3)

  // Search narrows further, also personal.
  await page.getByTestId('toolbar-search').click()
  await page.getByTestId('toolbar-search-input').fill('rewrite')
  await expect(page.getByTestId('row')).toHaveCount(1)
  await page.getByTestId('toolbar-search-input').fill('')

  // Save for everyone: the view changes for Ben too, live.
  await page.getByTestId('view-save').click()
  await expect(page.getByTestId('unsaved-view')).toBeHidden()
  await expect(ben.page.getByTestId('row')).toHaveCount(2)
  const saved = await call<Db>(ada, 'GET', `/databases/${db.id}`)
  expect(JSON.stringify(saved.views[0]!.config.filter)).toContain(option(db, 'Priority', 'High'))
})

test('combines conditions with "or" in the advanced editor and sorts by a number', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Advanced'))
  const db = await seed(ada, space.id)
  // A saved nested filter: Status is Done, or Estimate > 10.
  await call(ada, 'PATCH', `/views/${db.views[0]!.id}`, {
    config: {
      filter: {
        kind: 'or',
        items: [
          {
            kind: 'condition',
            field: prop(db, 'Status').id,
            operator: 'any_of',
            value: [option(db, 'Status', 'Done')],
          },
          { kind: 'condition', field: prop(db, 'Estimate').id, operator: 'greater', value: 10 },
        ],
      },
    },
  })
  const { page } = ada
  await openDatabase(page, db)
  await expect(page.getByTestId('row')).toHaveCount(2)
  await expect(rowOf(page, 'Small cleanup')).toBeVisible()
  await expect(rowOf(page, 'Big rewrite')).toBeVisible()

  // The advanced editor shows the group; switching to "and" leaves no row.
  await page.getByTestId('filter-chip').click()
  await expect(page.getByTestId('nested-filter')).toBeVisible()
  await page.getByTestId('filter-join').first().getByText('And').click()
  await expect(page.getByTestId('row')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByTestId('view-reset').click()
  await expect(page.getByTestId('row')).toHaveCount(2)

  // Sort descending by Estimate from the column menu.
  await page
    .locator(`[data-testid="column-header"][data-field="${prop(db, 'Estimate').id}"]`)
    .getByRole('button')
    .click()
  await page.getByTestId('sort-desc').click()
  await expect(page.getByTestId('row').first()).toContainText('Big rewrite')
})

test('groups the table by status, collapses groups and adds rows into a group', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Groups'))
  const db = await seed(ada, space.id)
  const { page } = ada
  await openDatabase(page, db)
  await page.getByRole('button', { name: 'Group', exact: true }).click()
  await page.getByTestId('group-field').click()
  await page.getByRole('option', { name: 'Status' }).click()
  await page.keyboard.press('Escape')
  const toggles = page.getByTestId('group-toggle')
  for (const name of ['Not started', 'In progress', 'Done'])
    await expect(toggles.filter({ hasText: name })).toBeVisible()
  await expect(toggles.filter({ hasText: 'In progress' })).toContainText('1')

  // Collapse "Done": its row disappears.
  await toggles.filter({ hasText: 'Done' }).click()
  await expect(rowOf(page, 'Small cleanup')).toBeHidden()

  // "New" below the "Not started" group creates a row with that status.
  await page.getByTestId('add-row').first().click()
  await page.getByTestId('cell-input').fill('Grouped row')
  await page.keyboard.press('Enter')
  await expect(toggles.filter({ hasText: 'Not started' })).toContainText('2')
})

test('a personal filter on a property that somebody else deletes is dropped with a note', async ({ as }) => {
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const space = await ada.api.createSpace(unique('Dropped'), [
    { subject: { kind: 'user', id: ben.userId }, role: 'edit' },
  ])
  const db = await seed(ada, space.id)
  const { page } = ada
  await openDatabase(page, db)
  for (const [button, field, value] of [
    ['toolbar-filter', 'Priority', 'High'],
    ['filter-add', 'Status', 'Not started'],
  ] as const) {
    await page.getByTestId(button).click()
    await page.getByRole('menuitem', { name: field }).click()
    await page.getByTestId('filter-value').click()
    await page.getByRole('option', { name: value }).click()
    await page.keyboard.press('Escape')
  }
  await expect(page.getByTestId('row')).toHaveCount(1)

  await call(ben, 'DELETE', `/databases/${db.id}/properties/${prop(db, 'Status').id}`)
  const note = page.getByRole('alert').filter({ hasText: 'A filter or an order that only you see was removed' })
  await expect(note).toBeVisible()
  // The other condition stays.
  await expect(page.getByTestId('filter-chip')).toHaveCount(1)
  await expect(page.getByTestId('row')).toHaveCount(2)
  await page.reload()
  await expect(page.getByTestId('row')).toHaveCount(2)
  await expect(page.getByTestId('filter-chip')).toContainText('High')
  await expect(note).toHaveCount(0)

  // An option that is gone.
  const priority = prop(db, 'Priority')
  await call(ben, 'PATCH', `/databases/${db.id}/properties/${priority.id}`, {
    definition: {
      type: priority.type,
      config: { options: priority.config.options!.filter((option) => option.name !== 'High') },
    },
    confirmLoss: true,
  })
  await expect(note).toBeVisible()
  await expect(page.getByTestId('filter-chip')).toHaveCount(0)
  await expect(page.getByTestId('row')).toHaveCount(3)
})
