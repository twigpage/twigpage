import { addressOf, expect, signIn, test, unique } from '../support/fixtures.ts'
import { createDatabase, openDatabase } from './databases/support.ts'

/** What the app says when the server is in trouble, and when the session has ended. */

test('trouble of the server is not told as "not found" or "no spaces"', async ({ as }) => {
  test.setTimeout(120_000)
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Trouble'))
  const { id } = await ada.api.createPage(space.id, 'Exists')
  const { page } = ada
  // With the live events: a server in trouble sends no news, and those of other tests would start requests again.
  let busy: string[] = []
  await page.route('**/api/v1/**', (route) => {
    const { pathname } = new URL(route.request().url())
    return busy.some((path) => pathname === `/api/v1${path}`)
      ? route.fulfill({ status: 503, contentType: 'text/html', body: 'busy' })
      : route.fallback()
  })
  const error = page.getByTestId('load-error')
  // The app asks a few times before it gives up.
  const patient = { timeout: 20_000 }

  busy = ['/events', `/pages/${id}`]
  await page.goto(`/p/${id}`)
  await expect(error).toBeVisible(patient)
  await expect(page.locator('main')).not.toContainText(/not found/i)
  busy = []
  await error.getByRole('button').click()
  await expect(page.getByTestId('page-title')).toHaveValue('Exists')

  busy = ['/events', '/spaces']
  await page.goto(`/s/${space.id}`)
  await expect(error).toBeVisible(patient)
  await expect(page.locator('main')).not.toContainText(/not found/i)
  busy = []
  await error.getByRole('button').click()
  await expect(error).toHaveCount(0)

  busy = ['/events', '/spaces', '/me/recent']
  await page.goto('/')
  await expect(error).toBeVisible(patient)
  await expect(page.locator('main')).not.toContainText(/no space/i)
})

test('signed out somewhere else with a database open: the app says so', async ({ as }) => {
  test.setTimeout(90_000)
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const space = await ada.api.createSpace(unique('Session'), [
    { subject: { kind: 'user', id: ben.userId }, role: 'edit' },
  ])
  const db = await createDatabase(ada, space.id, unique('Rows'))
  await openDatabase(ben.page, db)
  // Only this session: other tests run as the same person at the same time.
  await ben.api.call('POST', '/auth/logout')
  await expect(ben.page).toHaveURL(/\/sign-in\?.*reason=expired/, { timeout: 45_000 })
  // Signing in leads back to where the person was.
  const returnTo = new URL(ben.page.url()).searchParams.get('returnTo')
  expect(returnTo).toMatch(addressOf(db.id))
  await signIn(ben.page, 'Ben Editor')
})
