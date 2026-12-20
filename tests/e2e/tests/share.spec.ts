import type { Page } from '@playwright/test'
import { expect, reloadApp, test, unique } from '../support/fixtures.ts'

test('shares a page with a second person and takes it back', async ({ as }) => {
  // Ben signs in first, so that he exists and can be found in the people picker.
  const ben = await as('Ben Editor')
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Private'))
  const page = await ada.api.createPage(space.id, 'Salary bands')

  await ben.page.goto(`/p/${page.id}`)
  await expect(ben.page.getByRole('heading', { name: 'Page not found' })).toBeVisible()

  await ada.page.goto(`/p/${page.id}`)
  await ada.page.getByTestId('open-share').click()
  const dialog = ada.page.getByTestId('share-dialog')
  await expect(dialog.getByText('Inherited from the space')).toBeVisible()
  await dialog.getByTestId('restrict').click()
  await dialog.getByTestId('people-picker').fill('Ben')
  await ada.page.getByRole('option', { name: /Ben Editor/ }).click()
  const benRow = dialog.locator('[data-testid="grant-row"][data-name="Ben Editor"]')
  await expect(benRow).toBeVisible()
  await benRow.locator('input:not([type=hidden])').click()
  await ada.page.getByRole('option', { name: 'Can edit' }).click()
  await expect(dialog.getByText('This page has its own permissions')).toBeVisible()
  await dialog.getByRole('button', { name: 'Everyone signed in' }).click()
  await expect(dialog.getByRole('alert')).toContainText('Everyone who can sign in will be able to see this page.')
  await dialog.getByTestId('share-save').click()
  await expect(dialog.getByTestId('share-save')).toBeHidden()

  await reloadApp(ben.page)
  await expect(ben.page.getByTestId('page-title')).toHaveValue('Salary bands')
  await expect(ben.page.getByTestId('page-title')).toBeEditable()

  // Back to inheriting: Ben loses access again.
  await ada.page.getByTestId('open-share').click()
  await expect(dialog.getByText('This page has its own permissions')).toBeVisible()
  await dialog.getByRole('button', { name: 'Remove own permissions' }).click()
  await ada.page.getByTestId('confirm').click()
  await expect(dialog.getByText('Inherited from the space')).toBeVisible()
  await reloadApp(ben.page)
  await expect(ben.page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
})

test('shows a read-only view of permissions to people without full access', async ({ as }) => {
  const ada = await as('Ada Admin')
  const cleo = await as('Cleo Reader')
  const space = await ada.api.createSpace(unique('Readers'), [
    { subject: { kind: 'user', id: cleo.userId }, role: 'view' },
  ])
  const page = await ada.api.createPage(space.id, 'Read me')

  await cleo.page.goto(`/p/${page.id}`)
  await expect(cleo.page.getByTestId('page-title')).not.toBeEditable()
  await cleo.page.getByTestId('open-share').click()
  const dialog = cleo.page.getByTestId('share-dialog')
  await expect(dialog.getByText('Only people with full access can change who has access.')).toBeVisible()
  await expect(dialog.getByTestId('people-picker')).toHaveCount(0)
})

/** Keeps the news about changes of others away from a browser, as if it had missed them. */
const withoutNews = (page: Page) => page.route('**/api/v1/events*', (route) => route.abort())
const grant = (person: { userId: string }, role: string) => ({ subject: { kind: 'user', id: person.userId }, role })

test('does not give access back that somebody else has withdrawn while the dialog was open', async ({ as }) => {
  const [ada, ben, cleo] = [await as('Ada Admin'), await as('Ben Editor'), await as('Cleo Reader')]
  const space = await ada.api.createSpace(unique('Shared'))
  const page = await ada.api.createPage(space.id, 'Salaries')
  const put = (...grants: unknown[]) => ada.api.call('PUT', `/pages/${page.id}/grants`, { grants })
  const roles = async () =>
    (await ada.api.call<{ grants: { name: string; role: string }[] }>('GET', `/pages/${page.id}/grants`)).grants
      .map((g) => `${g.name}: ${g.role}`)
      .sort()
  await put(grant(ada, 'full'), grant(ben, 'full'), grant(cleo, 'view'))

  await withoutNews(ada.page)
  await ada.page.goto(`/p/${page.id}`)
  await ada.page.getByTestId('open-share').click()
  const dialog = ada.page.getByTestId('share-dialog')
  const row = (name: string) => dialog.locator(`[data-testid="grant-row"][data-name="${name}"]`)
  const choose = async (role: string) => {
    await row('Ben Editor').locator('input:not([type=hidden])').click()
    await ada.page.getByRole('option', { name: role }).click()
  }
  await expect(dialog.getByTestId('grant-row')).toHaveCount(3)
  await ben.api.call('PUT', `/pages/${page.id}/grants`, { grants: [grant(ada, 'full'), grant(ben, 'full')] })

  // The server refuses the old list, and the dialog shows the new one with the change that is not saved yet.
  await choose('Can edit')
  await dialog.getByTestId('share-save').click()
  await expect(dialog.getByTestId('changed-meanwhile')).toBeVisible()
  await expect(row('Cleo Reader')).toHaveCount(0)
  await expect(row('Ben Editor')).toContainText('not saved yet')
  expect(await roles()).toEqual(['Ada Admin: full', 'Ben Editor: full'])
  await dialog.getByTestId('share-save').click()
  await expect(dialog.getByTestId('share-save')).toBeHidden()
  expect(await roles()).toEqual(['Ada Admin: full', 'Ben Editor: edit'])

  // News that arrive while the dialog is open: the list follows at once, and an own change stays.
  await ada.page.unroute('**/api/v1/events*')
  await reloadApp(ada.page)
  await ada.page.getByTestId('open-share').click()
  await choose('Can comment')
  await put(grant(ada, 'full'), grant(ben, 'edit'), grant(cleo, 'view'))
  await expect(row('Cleo Reader')).toBeVisible()
  await expect(row('Cleo Reader')).not.toContainText('not saved yet')
  await expect(row('Ben Editor')).toContainText('not saved yet')
  await expect(dialog.getByTestId('changed-meanwhile')).toBeVisible()
})

test('keeps what others changed about the access to a space, in the administration too', async ({ as }) => {
  const [ada, ben, cleo] = [await as('Ada Admin'), await as('Ben Editor'), await as('Cleo Reader')]
  const name = unique('Managed')
  const space = await ada.api.createSpace(name, [grant(ben, 'full'), grant(cleo, 'view')])
  await withoutNews(ada.page)
  await ada.page.goto('/admin/spaces')
  await ada.page
    .getByTestId('admin-space')
    .filter({ hasText: name })
    .getByRole('button', { name: 'Permissions', exact: true })
    .click()
  const dialog = ada.page.getByTestId('space-permissions')
  const row = (person: string) => dialog.locator(`[data-testid="grant-row"][data-name="${person}"]`)
  await expect(dialog.getByTestId('grant-row')).toHaveCount(3)
  await ben.api.call('PUT', `/spaces/${space.id}/grants`, { grants: [grant(ada, 'full'), grant(ben, 'full')] })

  await row('Ben Editor').locator('input:not([type=hidden])').click()
  await ada.page.getByRole('option', { name: 'Can edit' }).click()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByTestId('changed-meanwhile')).toBeVisible()
  await expect(row('Cleo Reader')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByTestId('share-save')).toBeHidden()
  const { grants } = await ada.api.call<{ grants: { name: string; role: string }[] }>(
    'GET',
    `/spaces/${space.id}/grants`,
  )
  expect(grants.map((g) => `${g.name}: ${g.role}`).sort()).toEqual(['Ada Admin: full', 'Ben Editor: edit'])
})
