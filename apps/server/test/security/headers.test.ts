import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

let app: TestApp
let user: TestUser
beforeAll(async () => {
  app = await createTestApp()
  user = await app.user('Ada')
})
afterAll(() => app.close())

describe('headers', () => {
  it('lets no browser or proxy keep private answers of the API', async () => {
    for (const url of ['/api/v1/me', '/api/v1/spaces', '/api/v1/notifications']) {
      const response = await app.http.inject({ method: 'GET', url, headers: { cookie: user.cookie } })
      expect(response.statusCode, url).toBe(200)
      expect(response.headers['cache-control'], url).toBe('no-store')
    }
    // Errors as well: they can name things too.
    const missing = await app.http.inject({
      method: 'GET',
      url: '/api/v1/pages/00000000-0000-4000-8000-000000000000',
      headers: { cookie: user.cookie },
    })
    expect(missing.headers['cache-control']).toBe('no-store')
  })

  it('sends the protective headers and no CORS permission', async () => {
    const response = await app.http.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { cookie: user.cookie, origin: 'https://attacker.example.com' },
    })
    expect(response.headers['access-control-allow-origin']).toBeUndefined()
    expect(response.headers['access-control-allow-credentials']).toBeUndefined()
    expect(response.headers['x-content-type-options']).toBe('nosniff')
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(response.headers['content-security-policy']).toContain("script-src 'self'")
    expect(response.headers['x-frame-options']).toBe('SAMEORIGIN')
    expect(response.headers['referrer-policy']).toBe('no-referrer')
  })

  it('answers a CORS preflight without permission', async () => {
    const response = await app.http.inject({
      method: 'OPTIONS',
      url: '/api/v1/pages',
      headers: {
        origin: 'https://attacker.example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'x-csrf-token, content-type',
      },
    })
    expect(response.headers['access-control-allow-origin']).toBeUndefined()
  })
})
