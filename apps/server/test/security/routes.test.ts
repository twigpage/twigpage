import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RouteInfo } from '../../src/app.ts'
import { newId } from '../../src/core/ids.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

/**
 * Walks over every registered route, so that a new route cannot forget sign-in, the CSRF check or the scope of a token.
 * The exceptions are listed here on purpose: adding one is a decision somebody has to make in a review.
 */

/** Routes that answer without sign-in. */
const PUBLIC = [
  'GET /healthz',
  'GET /readyz',
  'GET /api/v1/auth/login',
  'GET /api/v1/auth/callback',
  'POST /api/v1/auth/logout',
  'GET /api/v1/instance',
  'GET /api/v1/openapi.json',
  // The MCP endpoint checks its token itself (see below); GET and DELETE only say that it is stateless.
  'GET /mcp',
  'DELETE /mcp',
]

/** Changing methods on routes that only read and therefore accept tokens with the scope `read`. */
const READ_ONLY = ['POST /api/v1/databases/:id/query', 'POST /api/v1/databases/:id/summary']

/** Routes for administrators. Whoever adds one here has made sure that it refuses everybody else. */
const ADMIN = [
  'POST /api/v1/admin/access',
  'GET /api/v1/admin/audit',
  'GET /api/v1/admin/deleted-spaces',
  'POST /api/v1/admin/deleted-spaces/:id/restore',
  'DELETE /api/v1/admin/deleted-spaces/:id',
  'GET /api/v1/admin/groups',
  'POST /api/v1/admin/groups',
  'PATCH /api/v1/admin/groups/:id',
  'DELETE /api/v1/admin/groups/:id',
  'GET /api/v1/admin/groups/:id/members',
  'PUT /api/v1/admin/groups/:id/members/:userId',
  'DELETE /api/v1/admin/groups/:id/members/:userId',
  'GET /api/v1/admin/imports',
  'POST /api/v1/admin/imports',
  'GET /api/v1/admin/imports/:id',
  'POST /api/v1/admin/imports/:id/cancel',
  'POST /api/v1/admin/service-accounts',
  'GET /api/v1/admin/users',
  'PATCH /api/v1/admin/users/:id',
  'DELETE /api/v1/admin/users/:id/sessions',
  'GET /api/v1/admin/users/:id/tokens',
  'POST /api/v1/admin/users/:id/tokens',
  'DELETE /api/v1/admin/users/:id/tokens/:tokenId',
]
/** A body or query that gets past the check of the request, which comes before the one of the person. */
const VALID: Record<string, { query?: string; body?: object }> = {
  'POST /api/v1/admin/access': { body: { targetId: newId() } },
  'DELETE /api/v1/admin/deleted-spaces/:id': { query: '?confirm=Name' },
  'POST /api/v1/admin/groups': { body: { name: 'Name' } },
  'PATCH /api/v1/admin/groups/:id': { body: {} },
  'POST /api/v1/admin/imports': { body: { source: 'example', token: 'token', spaceId: newId() } },
  'POST /api/v1/admin/service-accounts': { body: { name: 'Name' } },
  'PATCH /api/v1/admin/users/:id': { body: {} },
  'POST /api/v1/admin/users/:id/tokens': { body: { name: 'Name', scope: 'read', expiresInDays: 1 } },
}

const CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const key = (route: RouteInfo) => `${route.method} ${route.url}`

/** A concrete address for a route pattern. The objects do not exist: every check here must come before any lookup. */
function address(url: string): string {
  return url.replaceAll(/:(\w+)/g, (_, name: string) => {
    if (name === 'propertyId') return 'abcd'
    if (name === 'emoji') return encodeURIComponent('\u{1F44D}')
    if (name === 'system') return 'example'
    if (name === 'name') return 'file.txt'
    return newId()
  })
}

describe('every route', () => {
  let app: TestApp
  let user: TestUser
  let readToken: string
  let routes: RouteInfo[]

  beforeAll(async () => {
    app = await createTestApp()
    user = await app.user('Ada', { admin: true })
    readToken = await user.token('read')
    routes = app.routes.filter((route) => route.method !== 'HEAD' && route.method !== 'OPTIONS')
  })
  afterAll(() => app.close())

  it('knows the routes', () => {
    // A guard against an empty list, which would let every other test here pass.
    expect(routes.length).toBeGreaterThan(100)
    for (const entry of [...PUBLIC, ...READ_ONLY]) expect(routes.map(key)).toContain(entry)
  })

  it('marks exactly the listed routes as public', () => {
    const marked = routes.filter((route) => route.public).map(key)
    expect(marked.sort()).toEqual(PUBLIC.filter((entry) => entry.includes('/api/v1/')).sort())
  })

  it('keeps exactly the listed routes for administrators, and refuses everybody else', async () => {
    expect(
      routes
        .filter((route) => route.url.startsWith('/api/v1/admin/'))
        .map(key)
        .sort(),
    ).toEqual([...ADMIN].sort())
    const somebody = await app.user('Somebody')
    const wrong: string[] = []
    for (const route of routes) {
      if (!ADMIN.includes(key(route))) continue
      const { query = '', body } = VALID[key(route)] ?? {}
      const response = await app.http.inject({
        method: route.method as 'GET',
        url: address(route.url) + query,
        headers: { cookie: somebody.cookie, 'x-csrf-token': somebody.csrfToken },
        ...(body ? { payload: body } : {}),
      })
      if (response.statusCode !== 403) wrong.push(`${key(route)}: ${response.statusCode} ${response.body}`)
    }
    expect(wrong).toEqual([])
  })

  it('answers 401 without credentials, except on the public routes', async () => {
    const wrong: string[] = []
    for (const route of routes) {
      if (PUBLIC.includes(key(route)) || route.url === '/*') continue
      const response = await app.http.inject({
        method: route.method as 'GET',
        url: address(route.url),
        ...(CHANGING.has(route.method) ? { payload: {} } : {}),
      })
      if (response.statusCode !== 401) wrong.push(`${key(route)}: ${response.statusCode}`)
    }
    expect(wrong).toEqual([])
  })

  it('answers 401 with a session of a disabled account', async () => {
    const other = await app.user('Disabled')
    await app.ctx.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', other.id).execute()
    const wrong: string[] = []
    for (const route of routes) {
      if (PUBLIC.includes(key(route)) || !route.url.startsWith('/api/v1/')) continue
      const response = await app.http.inject({
        method: route.method as 'GET',
        url: address(route.url),
        headers: { cookie: other.cookie, 'x-csrf-token': other.csrfToken },
      })
      if (response.statusCode !== 401) wrong.push(`${key(route)}: ${response.statusCode}`)
    }
    expect(wrong).toEqual([])
  })

  it('refuses every changing request with a session but without the CSRF token', async () => {
    const wrong: string[] = []
    for (const route of routes) {
      if (!CHANGING.has(route.method) || !route.url.startsWith('/api/v1/')) continue
      for (const headers of [
        { cookie: user.cookie },
        { cookie: user.cookie, 'x-csrf-token': 'wrong' },
        { cookie: user.cookie, 'x-csrf-token': user.csrfToken, origin: 'https://attacker.example.com' },
      ]) {
        const response = await app.http.inject({
          method: route.method as 'POST',
          url: address(route.url),
          headers,
          payload: {},
        })
        if (response.statusCode !== 403) wrong.push(`${key(route)} ${JSON.stringify(headers)}: ${response.statusCode}`)
      }
    }
    expect(wrong).toEqual([])
  })

  it('refuses every change with a token of the scope read', async () => {
    const wrong: string[] = []
    for (const route of routes) {
      if (!CHANGING.has(route.method) || !route.url.startsWith('/api/v1/') || READ_ONLY.includes(key(route))) continue
      const response = await app.http.inject({
        method: route.method as 'POST',
        url: address(route.url),
        headers: { authorization: `Bearer ${readToken}` },
        payload: {},
      })
      if (response.statusCode !== 403) wrong.push(`${key(route)}: ${response.statusCode}`)
    }
    expect(wrong).toEqual([])
  })

  it('still lets a token of the scope read read', async () => {
    const response = await app.http.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { authorization: `Bearer ${readToken}` },
    })
    expect(response.statusCode).toBe(200)
  })

  it('refuses the MCP endpoint without a valid token', async () => {
    for (const headers of [{}, { authorization: 'Bearer twp_wrong' }, { cookie: user.cookie }]) {
      const response = await app.http.inject({
        method: 'POST',
        url: '/mcp',
        headers: { ...headers, accept: 'application/json, text/event-stream' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
      expect(response.statusCode).toBe(401)
    }
  })
})
