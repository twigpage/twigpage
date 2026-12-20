import { randomBytes } from 'node:crypto'

/** One migrated template database per test run; every test application gets a copy. */
export default async function setup(): Promise<() => Promise<void>> {
  process.env.TWIGPAGE_TEST_RUN = randomBytes(5).toString('hex')
  const { createTemplate, dropTemplate } = await import('./harness.ts')
  await createTemplate()
  return async () => {
    await dropTemplate()
  }
}
