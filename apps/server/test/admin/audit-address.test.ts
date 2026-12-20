import type { AuditEntry } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clientAddress } from '../../src/core/address.ts'
import type { Api } from '../../src/core/routes.ts'
import { createSession } from '../../src/mcp/api.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

/** The audit log says where a change came from. */

describe('the address of a request', () => {
  it('is kept in one plain form', () => {
    expect(clientAddress('203.0.113.7')).toBe('203.0.113.7')
    expect(clientAddress('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(clientAddress('::FFFF:203.0.113.7')).toBe('203.0.113.7')
    expect(clientAddress('2001:DB8::1F')).toBe('2001:db8::1f')
    expect(clientAddress('::1')).toBe('::1')
  })

  it('is unknown when it is no address', () => {
    for (const value of [undefined, null, '', 'unknown', '203.0.113.7, 198.51.100.9', '"><script>', '203.0.113.999'])
      expect(clientAddress(value), String(value)).toBeNull()
  })
})

/** Changes something that is recorded, with the headers a proxy would add. Returns the entry. */
async function disableWith(app: TestApp, admin: TestUser, headers: Record<string, string>): Promise<AuditEntry> {
  const target = await app.user('Leaving')
  const reply = await app.http.inject({
    method: 'PATCH',
    url: `/api/v1/admin/users/${target.id}`,
    headers: { cookie: admin.cookie, 'x-csrf-token': admin.csrfToken, 'content-type': 'application/json', ...headers },
    payload: JSON.stringify({ disabled: true }),
  })
  expect(reply.statusCode, reply.body).toBe(200)
  const audit = await admin.ok<{ items: AuditEntry[] }>('GET', `/admin/audit?targetId=${target.id}`)
  expect(audit.items.map((entry) => entry.action)).toEqual(['user.disabled'])
  return audit.items[0]!
}

describe('behind a proxy that is trusted', () => {
  let app: TestApp
  let admin: TestUser
  beforeAll(async () => {
    app = await createTestApp({ config: { TRUST_PROXY: '1' } })
    admin = await app.user('Administrator', { admin: true })
  })
  afterAll(() => app.close())

  it('records the address the proxy names', async () => {
    expect((await disableWith(app, admin, { 'x-forwarded-for': '203.0.113.7' })).ip).toBe('203.0.113.7')
    expect((await disableWith(app, admin, { 'x-forwarded-for': '2001:DB8::1f' })).ip).toBe('2001:db8::1f')
    expect((await disableWith(app, admin, { 'x-forwarded-for': '::ffff:203.0.113.7' })).ip).toBe('203.0.113.7')
  })

  it('believes the proxy, not what a visitor wrote into the header before it', async () => {
    const entry = await disableWith(app, admin, { 'x-forwarded-for': '198.51.100.9, 203.0.113.7' })
    expect(entry.ip).toBe('203.0.113.7')
  })

  it('records the change without an address when the header holds something else', async () => {
    expect((await disableWith(app, admin, { 'x-forwarded-for': '"><script>alert(1)</script>' })).ip).toBeNull()
    expect((await disableWith(app, admin, { 'x-forwarded-for': 'unknown' })).ip).toBeNull()
  })

  it('records the address of the connection when no proxy is in between', async () => {
    expect((await disableWith(app, admin, {})).ip).toBe('127.0.0.1')
  })

  it('carries the address of an agent on to the requests its tools make', async () => {
    const target = await app.user('Leaving')
    const header = `Bearer ${await admin.token('write')}`
    const session = createSession(app.http as unknown as Api, app.ctx, admin.actor, header, '203.0.113.42')
    await session.call('PATCH', `/admin/users/${target.id}`, { body: { disabled: true } })
    const audit = await admin.ok<{ items: AuditEntry[] }>('GET', `/admin/audit?targetId=${target.id}`)
    expect(audit.items.map((entry) => [entry.action, entry.ip])).toEqual([['user.disabled', '203.0.113.42']])
  })

  it('has no address for what the server does by itself', async () => {
    const target = await app.user('By the server')
    await app.ctx.transaction({ ...admin.actor, kind: 'system' }, (tx) =>
      tx.audit('user.sessions_ended', { kind: 'user', id: target.id }, { sessions: 0 }),
    )
    const audit = await admin.ok<{ items: AuditEntry[] }>('GET', `/admin/audit?targetId=${target.id}`)
    expect(audit.items.map((entry) => entry.ip)).toEqual([null])
  })
})

describe('without a trusted proxy', () => {
  let app: TestApp
  let admin: TestUser
  beforeAll(async () => {
    app = await createTestApp()
    admin = await app.user('Administrator', { admin: true })
  })
  afterAll(() => app.close())

  it('ignores the header anybody can send, and records the address of the connection', async () => {
    expect((await disableWith(app, admin, { 'x-forwarded-for': '203.0.113.7' })).ip).toBe('127.0.0.1')
  })
})
