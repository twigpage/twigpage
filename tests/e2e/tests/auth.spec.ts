import { expect, signIn, test } from '../support/fixtures.ts'

test('signs in through the provider, keeps the target page and signs out again', async ({ page }) => {
  await page.goto('/settings/profile')
  await expect(page).toHaveURL(/\/sign-in\?returnTo=/)
  await signIn(page, 'Ada Admin')
  await page.goto('/settings/profile')
  await expect(page.getByRole('heading', { name: 'Profile' })).toBeVisible()

  await page.getByTestId('account-menu').click()
  await page.getByTestId('sign-out').click()
  // The test provider asks before ending its own session.
  await page.getByRole('button', { name: 'Yes, sign me out' }).click()
  await expect(page).toHaveURL(/\/sign-in/)
  await page.goto('/settings/profile')
  await expect(page).toHaveURL(/\/sign-in/)
})

test('returns to the requested page after signing in', async ({ page }) => {
  await page.goto('/settings/tokens')
  await expect(page).toHaveURL(/returnTo=%2Fsettings%2Ftokens/)
  await page.getByRole('link', { name: /sign in/i }).click()
  await page.getByRole('button', { name: /Ben Editor/ }).click()
  await expect(page).toHaveURL(/\/settings\/tokens$/)
  await expect(page.getByRole('heading', { name: 'Access tokens' })).toBeVisible()
})

test('shows the not-found page for unknown pages', async ({ as }) => {
  const { page } = await as('Ben Editor')
  await page.goto('/p/01a280af-0000-7000-8000-000000000000')
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
})

test('explains in plain words why a sign-in did not work', async ({ page }) => {
  await page.goto('/sign-in?error=login_expired')
  await expect(page.getByText('The sign-in took too long. Please try again.')).toBeVisible()
  await page.goto('/sign-in?error=provider_unavailable')
  await expect(page.getByText(/sign-in service cannot be reached/)).toBeVisible()
  await page.goto('/sign-in?error=account_disabled')
  await expect(page.getByText(/Your account is disabled/)).toBeVisible()
})
