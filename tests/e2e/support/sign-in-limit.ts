import { test as base, type Page } from '@playwright/test'

const WAIT_MS = 5000

/**
 * The server allows 30 sign-ins a minute from one address, and all people of the tests come from one. Many short tests
 * reach that. Waits until the browser is at `arrived`, or back on the sign-in page because of the limit: then this
 * returns true after a pause, and the sign-in has to start again. The test gets the time it has waited.
 */
export async function waitedForSignInLimit(page: Page, arrived: (url: URL) => boolean): Promise<boolean> {
  const refused = (url: URL) => url.searchParams.get('error') === 'too_many_sign_ins'
  await page.waitForURL((url) => refused(url) || arrived(url))
  if (!refused(new URL(page.url()))) return false
  base.setTimeout(base.info().timeout + WAIT_MS + 2000)
  await page.waitForTimeout(WAIT_MS)
  return true
}
