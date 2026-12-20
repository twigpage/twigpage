import { createApp } from '../app.ts'
import { loadConfig } from '../config.ts'
import { createPool, migrate } from '../db/index.ts'
import { devSettings, ensureDatabase } from './environment.ts'
import { createExample } from './example.ts'

/** `pnpm --filter @twigpage/server seed`: fills the development database with the example workspace. */
const settings = devSettings()
const config = loadConfig({ ...settings.env, LOG_LEVEL: 'warn' })
await ensureDatabase(settings)
const pool = createPool(config.DATABASE_URL, 2)
await migrate(pool)
await pool.end()
const app = await createApp(config)
await app.http.ready()
await app.ctx.storage.prepare()
try {
  await createExample(app)
} finally {
  await app.stop()
}
