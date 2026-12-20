import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, startStack } from './stack.ts'

/** One application per run on a fresh database. Tests create their own spaces, so they do not depend on each other. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const verbose = process.env.E2E_VERBOSE === '1'
  // Publishing sites with a folder target write below this folder; tests read what arrived there.
  const publishFolder = join(ROOT, 'node_modules/.cache/twigpage-e2e', `publish-${process.env.E2E_RUN_ID}`)
  mkdirSync(publishFolder, { recursive: true })
  process.env.PUBLISH_FOLDER = publishFolder
  process.env.PUBLISH_DELAY_SECONDS ??= '1'
  const stack = await startStack({
    build: process.env.E2E_BUILD === '1' ? true : undefined,
    web: process.env.E2E_WEB === 'dev' ? 'dev' : 'built',
    log: verbose ? (line) => console.log(line) : undefined,
  })
  // Workers start after the global setup and inherit the environment.
  process.env.E2E_BASE_URL = stack.webUrl
  process.env.E2E_SERVER_URL = stack.serverUrl
  process.env.E2E_DATABASE = stack.databaseName
  return async () => {
    await stack.stop()
    rmSync(publishFolder, { recursive: true, force: true })
  }
}
