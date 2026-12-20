import { type ChildProcess, fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../harness.ts'
import { type Client, connect, createPage, paragraphs, setup, textOf, typeInto, until } from './helpers.ts'

const CHILD = fileURLToPath(new URL('./child-server.ts', import.meta.url))

export async function startChild(config: object, port = 0): Promise<{ child: ChildProcess; url: string }> {
  const child = fork(CHILD, [], {
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, TWIGPAGE_CHILD_CONFIG: JSON.stringify(config), TWIGPAGE_CHILD_PORT: String(port) },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  const url = await new Promise<string>((resolve, reject) => {
    child.on('message', (message: { type: string; url?: string }) => {
      if (message.type === 'ready') resolve(message.url!)
    })
    child.on('exit', (code) => reject(new Error(`child exited with ${code}`)))
  })
  return { child, url }
}

describe('docs crash', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp()
  })
  afterAll(() => app.close())

  it('loses nothing a connected client had when the server is killed during editing', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('crash test') })
    // A long debounce makes sure that unsaved changes are in memory when the process dies.
    const config = { ...app.config, SAVE_DEBOUNCE_MS: 5000, SAVE_MAX_DEBOUNCE_MS: 20000 }
    let server = await startChild(config)
    const port = Number(new URL(server.url).port)
    const target = { ...app, url: server.url } as TestApp
    const clients: Client[] = [connect(target, pageId, { user: owner }), connect(target, pageId, { user: owner })]
    try {
      await Promise.all(clients.map((c) => c.synced))
      const markers: string[] = []
      const type = async (rounds: number, tag: string) => {
        for (let i = 0; i < rounds; i++)
          for (const [n, client] of clients.entries()) {
            const marker = `K${tag}c${n}x${i}Z`
            markers.push(marker)
            typeInto(client, 0, `${marker} `)
            await new Promise((resolve) => setTimeout(resolve, 10))
          }
      }
      await type(15, 'a')
      await until(() => markers.every((m) => clients.every((c) => textOf(c.fragment).includes(m))))
      // Nothing saved yet: what the clients have exists only in the dying process and in the clients.
      const before = await app.ctx.db
        .selectFrom('page_docs')
        .select('revision')
        .where('page_id', '=', pageId)
        .executeTakeFirstOrThrow()
      expect(before.revision).toBe(1)
      server.child.kill('SIGKILL')
      await new Promise((resolve) => server.child.on('exit', resolve))
      // Typing goes on while the server is gone.
      await type(5, 'b')
      server = await startChild(config, port)
      await until(
        async () => {
          const stored = await app.ctx.db
            .selectFrom('page_docs')
            .select('revision')
            .where('page_id', '=', pageId)
            .executeTakeFirstOrThrow()
          if (stored.revision < 2) return false
          const md = (await app.ctx.docs.read(owner.actor, pageId, 'markdown')).markdown!
          return markers.every((m) => md.includes(m))
        },
        30_000,
        'all markers stored after the restart',
      )
      const md = (await app.ctx.docs.read(owner.actor, pageId, 'markdown')).markdown!
      for (const marker of markers) expect(md.split(marker).length - 1, marker).toBe(1)
    } finally {
      for (const client of clients) client.destroy()
      server.child.kill('SIGTERM')
      await new Promise((resolve) => server.child.on('exit', resolve))
    }
  }, 90_000)
})
