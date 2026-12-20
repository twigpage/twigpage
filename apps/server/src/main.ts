import { createApp } from './app.ts'
import { loadConfig } from './config.ts'
import { createPool, migrate } from './db/index.ts'

const config = loadConfig()
const pool = createPool(config.DATABASE_URL, 2)
await migrate(pool, (message) => console.log(JSON.stringify({ level: 30, msg: message })))
await pool.end()

const app = await createApp(config)
await app.start()

let stopping = false
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    app.ctx.log.info({ signal }, 'Stopping')
    app.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        app.ctx.log.error({ err: error }, 'Stop failed')
        process.exit(1)
      },
    )
  })
}
