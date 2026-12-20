import { createApp } from '../../apps/server/src/app.ts'
import type { Config } from '../../apps/server/src/config.ts'
import type { Docs } from '../../apps/server/src/docs/service.ts'
import { MemoryStorage } from '../../apps/server/src/files/storage.ts'

/**
 * The application in its own process, for tests that kill it. Like `apps/server/test/docs/child-server.ts`, plus
 * commands over IPC: run the version and derive jobs (the child runs no job queue), report memory, collect garbage.
 */
const config = JSON.parse(process.env['TWIGPAGE_CHILD_CONFIG'] ?? '{}') as Config
const port = Number(process.env['TWIGPAGE_CHILD_PORT'] ?? 0)
const app = await createApp(config, { storage: new MemoryStorage() })
const url = await app.http.listen({ host: '127.0.0.1', port })
const docs = app.ctx.docs as Docs

const commands: Record<string, () => Promise<unknown>> = {
  autoVersions: () => docs.autoVersions(),
  rederive: async () => docs.rederive(),
  async memory() {
    return {
      ...process.memoryUsage(),
      documents: docs.live.hocuspocus.documents.size,
      connections: docs.connections.count,
    }
  },
  async gc() {
    ;(globalThis as { gc?: () => void }).gc?.()
    return null
  },
}

process.on('message', (message: { type: string; id: number }) => {
  const command = commands[message.type]
  if (!command) return
  command().then(
    (result) => process.send?.({ id: message.id, result }),
    (error: unknown) => process.send?.({ id: message.id, error: String(error) }),
  )
})
process.on('SIGTERM', () => {
  void app.stop().then(() => process.exit(0))
})
process.send?.({ type: 'ready', url })
