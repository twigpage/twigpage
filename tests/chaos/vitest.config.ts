import { defineConfig } from 'vitest/config'

/** Targeted chaos tests against the real application; the long random run is `model.ts`. */
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ['*.test.ts'],
    globalSetup: ['../../apps/server/test/global-setup.ts'],
    maxWorkers: Number(process.env.TEST_WORKERS ?? 2),
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
})
