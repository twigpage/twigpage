import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import SwaggerParser from '@apidevtools/swagger-parser'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../harness.ts'

describe('web shell', () => {
  let app: TestApp
  let root: string

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'twigpage-web-'))
    await mkdir(join(root, 'assets'))
    await writeFile(
      join(root, 'index.html'),
      '<!doctype html><title>App</title><script type="module" src="/assets/app-1a2b3c4d.js"></script>',
    )
    await writeFile(join(root, 'assets', 'app-1a2b3c4d.js'), 'console.log(1)')
    await writeFile(join(root, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    app = await createTestApp({ config: { WEB_ROOT: root, TOKEN_RATE_LIMIT: '5' } })
  })
  afterAll(async () => {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  })

  const get = (url: string, headers: Record<string, string> = {}) => app.http.inject({ method: 'GET', url, headers })

  it('serves the web app with fitting caching', async () => {
    const index = await get('/')
    expect(index.statusCode).toBe(200)
    expect(index.headers['content-type']).toContain('text/html')
    expect(index.headers['cache-control']).toBe('no-store')
    const asset = await get('/assets/app-1a2b3c4d.js')
    expect(asset.body).toBe('console.log(1)')
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect((await get('/favicon.svg')).headers['cache-control']).toBe('no-cache')
    expect((await get('/index.html')).headers['cache-control']).toBe('no-store')
  })

  it('answers app routes with index.html, but not server paths or missing files', async () => {
    for (const path of [
      '/p/0190e1a2-0000-7000-8000-000000000000',
      '/p/team-handbook-0190e1a2-0000-7000-8000-000000000000',
      // A title somebody wrote into a link by hand may hold a dot; the address of a page is still no file.
      '/p/release-2.4-0190e1a2-0000-7000-8000-000000000000',
      '/Release-2.4-0190e1a200007000800000000000000a',
      '/sign-in?error=login_expired',
      '/admin/users',
    ]) {
      const reply = await get(path)
      expect(reply.statusCode, path).toBe(200)
      expect(reply.body).toContain('<title>App</title>')
      expect(reply.headers['cache-control']).toBe('no-store')
    }
    for (const path of [
      '/api/v1/nothing-here',
      '/api',
      '/collab/x',
      '/assets/missing-123.js',
      '/robots.txt',
      '/p/missing-123.js',
      '/p/0190e1a2-0000-7000-8000-000000000000/history.json',
    ]) {
      const reply = await get(path)
      expect(reply.statusCode, path).toBe(404)
      expect(reply.json()).toEqual({ error: { code: 'not_found', message: 'Not found.' } })
    }
    for (const path of ['/../package.json', '/%2e%2e/%2e%2e/etc/passwd', '/assets/..%2f..%2fetc%2fpasswd']) {
      const reply = await get(path)
      expect(reply.body, path).not.toContain('root:')
      expect(reply.body, path).not.toContain('"name"')
    }
  })

  it('sets strict security headers everywhere', async () => {
    for (const path of ['/', '/api/v1/instance', '/api/v1/me', '/healthz']) {
      const reply = await get(path)
      const csp = String(reply.headers['content-security-policy'])
      expect(csp, path).toContain("default-src 'self'")
      expect(csp).toContain("script-src 'self';")
      expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/)
      expect(csp).toContain("img-src 'self' data: blob:")
      expect(csp).toContain("frame-ancestors 'none'")
      expect(csp).toContain("object-src 'self'")
      // The test address is plain HTTP, so no upgrade and no HSTS.
      expect(csp).not.toContain('upgrade-insecure-requests')
      expect(reply.headers['strict-transport-security']).toBeUndefined()
      expect(reply.headers['x-content-type-options']).toBe('nosniff')
      expect(reply.headers['x-frame-options']).toBe('SAMEORIGIN')
      expect(reply.headers['referrer-policy']).toBe('no-referrer')
    }
  })

  it('reports health and readiness outside the API', async () => {
    expect((await get('/healthz')).json()).toEqual({ ok: true })
    const ready = await get('/readyz')
    expect(ready.statusCode).toBe(200)
    expect(ready.json()).toEqual({ ok: true, checks: { database: 'ok', storage: 'ok' } })
    // A migration the database does not know makes the instance not ready.
    await sql`delete from schema_migrations`.execute(app.ctx.db)
    const behind = await get('/readyz')
    expect(behind.statusCode).toBe(503)
    expect(behind.json().checks.database).toBe('failed')
  })

  it('limits requests per token', async () => {
    const person = await app.user('Rita Rate')
    const token = await person.token('read')
    const statuses: number[] = []
    for (let i = 0; i < 7; i++)
      statuses.push((await get('/api/v1/me', { authorization: `Bearer ${token}` })).statusCode)
    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200])
    const limited = await get('/api/v1/me', { authorization: `Bearer ${token}` })
    expect(limited.statusCode).toBe(429)
    expect(limited.json().error.code).toBe('rate_limited')
    // Another token and the browser session are not affected.
    expect((await get('/api/v1/me', { authorization: `Bearer ${await person.token('read')}` })).statusCode).toBe(200)
    for (let i = 0; i < 7; i++) expect((await person.request('GET', '/me')).status).toBe(200)
  })

  it('publishes a valid OpenAPI document of the API', async () => {
    const reply = await get('/api/v1/openapi.json')
    expect(reply.statusCode).toBe(200)
    const document = reply.json()
    expect(document.openapi).toMatch(/^3\.1\./)
    expect(Object.keys(document.paths)).toEqual(
      expect.arrayContaining(['/api/v1/me', '/api/v1/me/tokens', '/api/v1/admin/users/{id}', '/api/v1/events']),
    )
    expect(Object.keys(document.paths).some((path) => path.includes('healthz') || path === '/*')).toBe(false)
    await SwaggerParser.validate(structuredClone(document))
  })
})

describe('web shell without a built web app', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp()
  })
  afterAll(() => app?.close())

  it('answers unknown addresses with a JSON error', async () => {
    const reply = await app.http.inject({ method: 'GET', url: '/p/123' })
    expect(reply.statusCode).toBe(404)
    expect(reply.json().error.code).toBe('not_found')
  })
})
