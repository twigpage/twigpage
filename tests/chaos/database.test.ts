import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, DEV_HOST, type TestApp } from '../../apps/server/test/harness.ts'
import { tcpProxy } from './support.ts'

/** A database connection that breaks while a transaction waits between two statements must not end the process. */

describe('chaos: database connections', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp()
  })
  afterAll(() => app.close())

  it('survives a connection cut while it is checked out and idle', async () => {
    const proxy = await tcpProxy(DEV_HOST, 5440)
    const url = new URL(app.config.DATABASE_URL)
    url.host = `127.0.0.1:${proxy.port}`
    try {
      const child = fork(fileURLToPath(new URL('./pool-holder.ts', import.meta.url)), [], {
        execArgv: ['--import', 'tsx'],
        env: { ...process.env, CHAOS_DATABASE_URL: url.toString() },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      })
      const messages: string[] = []
      child.on('message', (message: string) => {
        messages.push(message)
        if (message === 'holding') {
          proxy.cut(true)
          setTimeout(() => proxy.cut(false), 300)
        }
      })
      const code = await new Promise<number | null>((resolve) => child.on('exit', resolve))
      expect(messages.at(-1)).toMatch(/^alive/)
      expect(code).toBe(0)
    } finally {
      await proxy.close()
    }
  })
})
