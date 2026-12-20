import type { Page } from '@playwright/test'

/**
 * Signs in at the test provider of `stack/`: its page has one button per person. For another provider, write a module
 * with the same export and name its path in SOAK_SIGN_IN.
 */
export async function signIn(page: Page, person: { key: string; name: string }, appUrl: string): Promise<void> {
  await page.goto(`${appUrl}/sign-in`)
  await page.getByRole('link', { name: /sign in|anmelden/i }).click()
  await page.getByRole('button', { name: new RegExp(person.name) }).click()
  await page.waitForURL((url) => url.origin === new URL(appUrl).origin && !url.pathname.startsWith('/sign-in'))
}
