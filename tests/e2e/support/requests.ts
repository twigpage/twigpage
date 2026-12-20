import type { Page } from '@playwright/test'

/**
 * Holds back the requests of one method to an address, as a slow server does. `arrived(n)` waits until n of them are
 * on their way, `release` lets them and all later ones through.
 */
export async function holdRequests(page: Page, url: string, method: string) {
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let count = 0
  const waiting: { n: number; resolve(): void }[] = []
  await page.route(url, async (route) => {
    if (route.request().method() !== method) return route.fallback()
    count += 1
    for (const one of waiting) if (count >= one.n) one.resolve()
    await released
    // The page can be gone by then.
    await route.continue().catch(() => {})
  })
  return {
    release,
    count: () => count,
    arrived: (n = 1) =>
      new Promise<void>((resolve) => {
        if (count >= n) resolve()
        else waiting.push({ n, resolve })
      }),
  }
}
