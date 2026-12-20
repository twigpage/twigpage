import { createApp } from '../app.ts'
import { loadConfig } from '../config.ts'
import { createPool, migrate } from '../db/index.ts'
import { DEV_CLIENT_ID, devSettings, ensureDatabase } from './environment.ts'
import { startDevProvider, TEST_PEOPLE } from './provider.ts'

/**
 * `pnpm --filter @twigpage/server dev`: migrates the development database, starts the test sign-in provider and the
 * server. `tsx watch` restarts all of it when a file changes.
 */
const settings = devSettings()
const config = loadConfig({ ...settings.env })

await ensureDatabase(settings)
const pool = createPool(config.DATABASE_URL, 2)
await migrate(pool, (message) => console.log(message))
await pool.end()

const provider = await startDevProvider({
  host: '0.0.0.0',
  port: settings.oidcPort,
  issuer: config.OIDC_ISSUER,
  clientId: DEV_CLIENT_ID,
  redirectUris: [`${config.PUBLIC_URL}/api/v1/auth/callback`],
  postLogoutRedirectUris: [`${config.PUBLIC_URL}/sign-in`],
})
const app = await createApp(config)
const address = await app.start()

console.log(`
Twigpage development server
  API:            ${address}/api/v1  (OpenAPI: ${address}/api/v1/openapi.json)
  Web app:        ${config.PUBLIC_URL}  (start it with: pnpm --filter @twigpage/web dev)
  Test sign-in:   ${provider.issuer}  (${TEST_PEOPLE.map((p) => p.name).join(', ')})
  Database:       ${config.DATABASE_URL.replace(/:[^:@/]+@/, ':***@')}
`)

let stopping = false
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    Promise.all([app.stop(), provider.close()]).then(
      () => process.exit(0),
      (error: unknown) => {
        console.error('Stop failed', error)
        process.exit(1)
      },
    )
  })
}
