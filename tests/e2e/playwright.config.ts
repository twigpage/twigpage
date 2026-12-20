import { existsSync } from 'node:fs'
import { defineConfig, devices } from '@playwright/test'

// Workers inherit the variable, so the main process and its workers agree on the folder.
process.env.E2E_RUN_ID ??= String(process.pid)

/**
 * End-to-end tests against the real server, database and built web app (see `support/stack.ts`). The shared test
 * services run on `TWIGPAGE_DEV_HOST`. Run with `pnpm test:e2e` from the repository root.
 */
const chromium =
  process.env.CHROMIUM_PATH ?? ['/usr/bin/chromium', '/usr/bin/chromium-browser'].find((path) => existsSync(path))

/** With slowed-down browsers (`E2E_CPU_SLOWDOWN`, see `support/fixtures.ts`) the tests look for mistakes, not for speed. */
const patience = Number(process.env.E2E_CPU_SLOWDOWN ?? 1) > 1 ? 4 : 1

export default defineConfig({
  testDir: './tests',
  globalSetup: './support/global-setup.ts',
  // One worker by default: the machine is shared, and the sign-in flows are cheap enough to run one after another.
  workers: Number(process.env.TEST_WORKERS ?? 1),
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  timeout: 60_000 * patience,
  expect: { timeout: 10_000 * patience },
  // On GitHub each failure is also shown on the page of the run.
  reporter: process.env.GITHUB_ACTIONS ? [['list'], ['github']] : [['list']],
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    trace: 'off',
    screenshot: 'only-on-failure',
    launchOptions: {
      // The preinstalled Chromium of the container; Playwright's own browsers are not downloaded.
      // The system's Chromium if there is one, else the browser Playwright installed.
      ...(chromium ? { executablePath: chromium } : {}),
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    },
  },
  projects: [
    // Everything, in English at the size of a desktop.
    { name: 'desktop' },
    // The main tasks of a person again, in the other language and with a finger on the size of a phone.
    { name: 'German', testMatch: 'tasks.spec.ts', use: { locale: 'de-DE' } },
    {
      name: 'phone',
      testMatch: 'tasks.spec.ts',
      use: { locale: 'de-DE', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
    },
  ],
  // Per run: Playwright empties the folder at the start, which would destroy the results of a parallel run.
  outputDir: `./test-results/${process.env.E2E_RUN_ID}`,
})
