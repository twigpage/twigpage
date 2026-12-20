import { afterAll, beforeAll, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../harness.ts'
import { blocks, ids, type McpTestClient, mcpClient } from './client.ts'

let app: TestApp
let clients: McpTestClient[]
const AGENTS = 5
const ROUNDS = 8

beforeAll(async () => {
  app = await createTestApp({ listen: true })
  clients = []
  for (let i = 0; i < AGENTS; i++) {
    const user = await app.user(`Agent ${i}`)
    clients.push(await mcpClient(app, await user.token()))
  }
  const users = await app.ctx.db.selectFrom('users').select('id').execute()
  await app.space(Object.fromEntries(users.map((u) => [u.id, 'edit' as const])))
}, 60_000)

afterAll(async () => {
  for (const client of clients ?? []) await client.close()
  await app?.close()
})

it('five agents edit one page at once: no mark is lost or doubled, outdated edits are refused and repeated', async () => {
  const spaces = await clients[0]!.ok('list_pages', {})
  const spaceId = /\(space ([0-9a-f-]{36})\)/.exec(spaces)![1]
  const pageId = ids(await clients[0]!.ok('create_page', { spaceId, title: 'Shared', markdown: 'Shared list' }))[0]!
  let refused = 0

  const agent = async (client: McpTestClient, n: number) => {
    for (let round = 1; round <= ROUNDS; round++) {
      // Marks of their own: appends need no checksum and must all arrive.
      await client.ok('edit_page', { pageId, operations: [{ op: 'append', markdown: `own mark m${n}x${round}` }] })
      // One shared block that everybody rewrites: read, change, write with the checksum; repeat when refused.
      for (let tries = 0; ; tries++) {
        if (tries > 100) throw new Error('No progress')
        const page = await client.ok('get_page', { pageId })
        const shared = blocks(page).find((b) => b.line.startsWith('Shared list'))
        if (!shared) throw new Error(`The shared block is missing:\n${page}`)
        const result = await client.call('edit_page', {
          pageId,
          operations: [
            { op: 'replace', blockId: shared.id, checksum: shared.checksum, markdown: `${shared.line} s${n}x${round}` },
          ],
        })
        if (!result.isError) break
        expect(result.text).toContain('Nothing was changed')
        refused++
      }
    }
  }
  await Promise.all(clients.map((client, n) => agent(client, n)))

  const text = await clients[0]!.ok('get_page', { pageId, format: 'markdown' })
  const expected = clients.flatMap((_, n) => Array.from({ length: ROUNDS }, (__, r) => `${n}x${r + 1}`)).sort()
  const own = [...text.matchAll(/own mark m(\d+x\d+)/g)].map((m) => m[1]!).sort()
  const shared = [.../Shared list.*/.exec(text)![0].matchAll(/ s(\d+x\d+)/g)].map((m) => m[1]!).sort()
  expect(own).toEqual(expected)
  expect(shared).toEqual(expected)
  console.log(`parallel agents: ${refused} outdated edits refused and repeated`)
  expect(refused).toBeGreaterThan(0)
}, 180_000)
