import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

/** Deeply nested input must end in a clean refusal, never in a crash or a stack overflow that takes the request down. */
let app: TestApp
let user: TestUser
let spaceId: string
beforeAll(async () => {
  app = await createTestApp()
  user = await app.user('Ada')
  spaceId = await app.space({ [user.id]: 'full' })
})
afterAll(() => app.close())

const nest = (depth: number, inner: string, open: (s: string) => string): string => {
  let text = inner
  for (let i = 0; i < depth; i++) text = open(text)
  return text
}

async function raw(method: 'POST' | 'PATCH', url: string, payload: string) {
  return app.http.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie: user.cookie, 'x-csrf-token': user.csrfToken, 'content-type': 'application/json' },
    payload,
  })
}

describe('deep nesting', () => {
  it('refuses deeply nested filters cleanly', async () => {
    const database = await user.ok('POST', '/databases', { spaceId, parentId: null, title: 'D', properties: [] })
    const condition = '{"kind":"condition","field":"title","operator":"contains","value":"x"}'
    // 120 levels stay below the limit for the body and are refused by the filter itself.
    for (const depth of [20, 120, 2_000, 100_000]) {
      const filter = nest(depth, condition, (s) => `{"kind":"and","items":[${s}]}`)
      const started = performance.now()
      const response = await raw('POST', `/databases/${database.id}/query`, `{"filter":${filter}}`)
      expect(response.statusCode, `depth ${depth}: ${response.body.slice(0, 200)}`).toBe(400)
      expect(performance.now() - started, `depth ${depth}`).toBeLessThan(5_000)
    }
  })

  it('refuses deeply nested blocks and values cleanly', async () => {
    const page = await user.ok('POST', '/pages', { spaceId, parentId: null, title: 'P' })
    const block = nest(50_000, '[]', (s) => `[{"type":"paragraph","children":${s}}]`)
    const created = await raw(
      'POST',
      '/pages',
      `{"spaceId":"${spaceId}","parentId":null,"title":"x","blocks":${block}}`,
    )
    expect(created.statusCode, created.body.slice(0, 200)).toBeLessThan(500)
    const value = nest(100_000, '1', (s) => `[${s}]`)
    const changed = await raw('PATCH', `/pages/${page.id}/properties`, `{"set":{"abcd":${value}}}`)
    expect(changed.statusCode, changed.body.slice(0, 200)).toBeLessThan(500)
    expect((await user.request('GET', '/me')).status).toBe(200)
  })
})
