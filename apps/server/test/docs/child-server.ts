import { monitorEventLoopDelay } from 'node:perf_hooks'
import { pino } from 'pino'
import { createApp } from '../../src/app.ts'
import type { Config } from '../../src/config.ts'
import { MemoryStorage } from '../../src/files/storage.ts'

/**
 * Runs the application in its own process, for tests that kill it and for load tests. Configuration comes as JSON in
 * TWIGPAGE_CHILD_CONFIG; the address is sent to the parent over IPC. `{ type: 'delay' }` answers with event loop
 * delay percentiles in milliseconds; SIGTERM stops the application cleanly.
 */
const config = JSON.parse(process.env['TWIGPAGE_CHILD_CONFIG'] ?? '{}') as Config
const port = Number(process.env['TWIGPAGE_CHILD_PORT'] ?? 0)
const app = await createApp(config, { storage: new MemoryStorage(), log: pino({ level: config.LOG_LEVEL }) })
const url = await app.http.listen({ host: '127.0.0.1', port })
const delay = monitorEventLoopDelay({ resolution: 1 })
delay.enable()
process.on('message', (message: { type: string }) => {
  if (message.type === 'delay') {
    const ms = (value: number) => Math.round(value / 1e4) / 100
    process.send?.({
      type: 'delay',
      p50: ms(delay.percentile(50)),
      p99: ms(delay.percentile(99)),
      max: ms(delay.max),
    })
    delay.reset()
  }
})
process.on('SIGTERM', () => {
  void app.stop().then(() => process.exit(0))
})
process.send?.({ type: 'ready', url })
