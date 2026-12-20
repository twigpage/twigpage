import { expect, test } from '../support/fixtures.ts'

test('switches to German and dark mode, and both stay after reloading', async ({ as }) => {
  const dan = await as('Dan Outsider')
  const { page } = dan
  await page.goto('/settings/preferences')
  await page.getByTestId('language-select').click()
  await page.getByRole('option', { name: 'Deutsch' }).click()
  await expect(page.getByRole('heading', { name: 'Darstellung und Sprache' })).toBeVisible()
  await page.getByTestId('theme-control').getByText('Dunkel').click()
  await expect(page.locator('html')).toHaveAttribute('data-mantine-color-scheme', 'dark')

  await page.reload()
  await expect(page.getByRole('heading', { name: 'Darstellung und Sprache' })).toBeVisible()
  await expect(page.getByTestId('open-search')).toContainText('Suche')
  await expect(page.locator('html')).toHaveAttribute('data-mantine-color-scheme', 'dark')
  await expect(page.locator('html')).toHaveAttribute('lang', 'de')

  // Back to automatic: the browser language (English here) applies again.
  await page.getByTestId('language-select').click()
  await page.getByRole('option', { name: 'Automatisch (Sprache des Browsers)' }).click()
  await expect(page.getByRole('heading', { name: 'Appearance and language' })).toBeVisible()
})

test('uses the browser language when nothing is chosen', async ({ as }) => {
  const cleo = await as('Cleo Reader', { locale: 'de-DE' })
  await cleo.page.goto('/settings/profile')
  await expect(cleo.page.getByRole('heading', { name: 'Profil' })).toBeVisible()
  await expect(cleo.page.getByTestId('open-trash')).toContainText('Papierkorb')
})

test('creates an access token, shows it once and revokes it', async ({ as, request }) => {
  const ben = await as('Ben Editor')
  const { page } = ben
  await page.goto('/settings/tokens')
  await page.getByTestId('new-token').click()
  await page.getByTestId('token-name').fill('Build script')
  await page.getByTestId('create-token').click()
  const secret = page.getByTestId('secret-value')
  await expect(secret).not.toBeEmpty()
  const value = (await secret.textContent())?.trim() ?? ''

  // The token works against the API on its own, without the browser's session cookie.
  const response = await request.get('/api/v1/me', { headers: { authorization: `Bearer ${value}` } })
  expect(response.ok()).toBe(true)

  await page.getByRole('alert').filter({ has: secret }).getByRole('button', { name: 'Close' }).click()
  const row = page.getByTestId('token-row').filter({ hasText: 'Build script' })
  await expect(row).toBeVisible()
  await expect(page.getByText(value)).toHaveCount(0)
  await row.getByRole('button', { name: /Revoke/ }).click()
  await page.getByTestId('confirm').click()
  await expect(row).toHaveCount(0)
})
