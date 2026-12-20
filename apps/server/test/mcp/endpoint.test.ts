import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { ids, mcpClient } from './client.ts'

let app: TestApp
let owner: TestUser
let spaceId: string
const LIMIT = 25

beforeAll(async () => {
  app = await createTestApp({ listen: true, config: { TOKEN_RATE_LIMIT: String(LIMIT) } })
  owner = await app.user('Owner')
  spaceId = await app.space({ [owner.id]: 'full' })
})
afterAll(() => app?.close())

const post = (headers: Record<string, string>, body: unknown = { jsonrpc: '2.0', id: 1, method: 'tools/list' }) =>
  fetch(`${app.url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  })

describe('the MCP endpoint', () => {
  it('needs a valid token', async () => {
    const none = await post({})
    expect(none.status).toBe(401)
    expect(none.headers.get('www-authenticate')).toBe('Bearer')
    expect((await none.json()).error.message).toMatch(/Send an access token/)
    expect((await post({ authorization: 'Bearer twp_invalid' })).status).toBe(401)
    const revoked = await owner.token()
    await app.ctx.db.updateTable('api_tokens').set({ revoked_at: new Date() }).execute()
    expect((await post({ authorization: `Bearer ${revoked}` })).status).toBe(401)
    // A session cookie is no way in: MCP is for tokens.
    expect((await post({ cookie: owner.cookie })).status).toBe(401)
  })

  it('refuses requests from other websites and offers only POST', async () => {
    const token = await owner.token()
    expect((await post({ authorization: `Bearer ${token}`, origin: 'https://attacker.example.com' })).status).toBe(403)
    expect((await post({ authorization: `Bearer ${token}`, origin: 'http://localhost:3000' })).status).not.toBe(403)
    const get = await fetch(`${app.url}/mcp`, { headers: { authorization: `Bearer ${token}` } })
    expect(get.status).toBe(405)
    expect(get.headers.get('allow')).toBe('POST')
  })

  it('limits requests per token, counting each MCP request once', async () => {
    const token = await owner.token()
    const client = await mcpClient(app, token)
    const page = ids(await client.ok('create_page', { spaceId, title: 'Counted', markdown: 'Text' }))[0]!
    // Connecting and creating took three requests. Each get_page makes several API calls inside, which do not count.
    for (let i = 0; i < LIMIT - 4; i++) await client.ok('get_page', { pageId: page })
    let refused = false
    for (let i = 0; i < 5 && !refused; i++) {
      try {
        await client.call('get_page', { pageId: page })
      } catch (error) {
        refused = /429|rate/i.test(String(error))
      }
    }
    expect(refused).toBe(true)
    // Another token of the same person has its own budget.
    const other = await mcpClient(app, await owner.token())
    expect(await other.ok('get_page', { pageId: page })).toContain('Counted')
    await client.close()
    await other.close()
  })

  it('marks changes as made by an agent, also in the stored events', async () => {
    const client = await mcpClient(app, await owner.token())
    const page = ids(await client.ok('create_page', { spaceId, title: 'By agent' }))[0]!
    await client.close()
    const { rows } = await sql<{
      agent: boolean
      actor_id: string
    }>`select agent, actor_id from events where page_id = ${page}`.execute(app.ctx.db)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((row) => row.agent && row.actor_id === owner.id)).toBe(true)
  })
})
