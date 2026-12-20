import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newId } from '../../src/core/ids.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

describe('sessions, tokens and the own account', () => {
  let app: TestApp
  let person: TestUser

  beforeAll(async () => {
    app = await createTestApp()
    person = await app.user('Sam Session')
  })
  afterAll(() => app?.close())

  const withToken = (token: string, method: 'GET' | 'PATCH' | 'POST' | 'DELETE', path: string, body?: unknown) =>
    app.http.inject({
      method,
      url: `/api/v1${path}`,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    })

  it('describes the installation without sign-in', async () => {
    const reply = await app.http.inject({ method: 'GET', url: '/api/v1/instance' })
    expect(reply.statusCode).toBe(200)
    expect(reply.json()).toMatchObject({
      name: 'Twigpage',
      defaultLocale: 'en',
      maxUploadBytes: 200 * 1024 * 1024,
      sourceUrl: 'https://github.com/twigpage/twigpage',
    })
    expect((await app.http.inject({ method: 'GET', url: '/api/v1/me' })).statusCode).toBe(401)
  })

  it('returns and changes the own settings, keeping the ones not sent', async () => {
    const me = await person.ok('GET', '/me')
    expect(me).toMatchObject({ user: { id: person.id }, isAdmin: false, csrfToken: person.csrfToken })
    expect(me.settings).toEqual({
      locale: null,
      theme: 'system',
      email: ['mention', 'reply', 'assigned', 'verification_due'],
    })
    await person.ok('PATCH', '/me', { settings: { locale: 'de' } })
    const changed = await person.ok('PATCH', '/me', { settings: { theme: 'dark' } })
    expect(changed.settings).toMatchObject({ locale: 'de', theme: 'dark' })
    expect((await person.request('PATCH', '/me', { settings: { theme: 'neon' } })).status).toBe(400)
  })

  it('needs the CSRF token and our own origin for changes with the session cookie', async () => {
    const send = (headers: Record<string, string>) =>
      app.http.inject({
        method: 'PATCH',
        url: '/api/v1/me',
        headers: { cookie: person.cookie, 'content-type': 'application/json', ...headers },
        payload: JSON.stringify({ settings: { theme: 'light' } }),
      })
    expect((await send({})).statusCode).toBe(403)
    expect((await send({ 'x-csrf-token': 'wrong' })).statusCode).toBe(403)
    expect((await send({ 'x-csrf-token': person.csrfToken, origin: 'https://evil.example.com' })).statusCode).toBe(403)
    expect((await send({ 'x-csrf-token': person.csrfToken, origin: 'null' })).statusCode).toBe(403)
    expect((await send({ 'x-csrf-token': person.csrfToken, origin: 'http://localhost:3000' })).statusCode).toBe(200)
    // Reading needs no token.
    expect(
      (await app.http.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: person.cookie } })).statusCode,
    ).toBe(200)
  })

  it('ends expired and idle sessions', async () => {
    const { db } = app.ctx
    const expired = await app.user('Expired')
    await db
      .updateTable('sessions')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where('user_id', '=', expired.id)
      .execute()
    expect((await expired.request('GET', '/me')).status).toBe(401)
    const idle = await app.user('Idle')
    const longAgo = new Date(Date.now() - (app.config.SESSION_IDLE_DAYS * 86_400_000 + 60_000))
    await db.updateTable('sessions').set({ last_seen_at: longAgo }).where('user_id', '=', idle.id).execute()
    expect((await idle.request('GET', '/me')).status).toBe(401)
    // Use keeps a session alive.
    const active = await app.user('Active')
    const almost = new Date(Date.now() - (app.config.SESSION_IDLE_DAYS * 86_400_000 - 60_000))
    await db.updateTable('sessions').set({ last_seen_at: almost }).where('user_id', '=', active.id).execute()
    expect((await active.request('GET', '/me')).status).toBe(200)
    const row = await db
      .selectFrom('sessions')
      .select('last_seen_at')
      .where('user_id', '=', active.id)
      .executeTakeFirstOrThrow()
    expect(row.last_seen_at.getTime()).toBeGreaterThan(Date.now() - 60_000)
  })

  it('creates personal tokens only in a session, and shows the secret once', async () => {
    const created = await person.ok('POST', '/me/tokens', { name: 'Laptop', scope: 'write', expiresInDays: 30 })
    expect(created.token).toMatch(/^twp_/)
    expect(created.token.startsWith(created.prefix)).toBe(true)
    const list = await person.ok('GET', '/me/tokens')
    expect(list).toEqual([expect.objectContaining({ id: created.id, name: 'Laptop', scope: 'write' })])
    expect(list[0].token).toBeUndefined()
    // A token cannot mint further tokens.
    const minted = await withToken(created.token, 'POST', '/me/tokens', { name: 'x', scope: 'write', expiresInDays: 1 })
    expect(minted.statusCode).toBe(403)
    expect(
      (await person.request('POST', '/me/tokens', { name: 'x', scope: 'write', expiresInDays: 9999 })).status,
    ).toBe(400)
    await person.ok('DELETE', `/me/tokens/${created.id}`)
    expect((await withToken(created.token, 'GET', '/me')).statusCode).toBe(401)
    expect((await person.request('DELETE', `/me/tokens/${created.id}`)).status).toBe(404)
  })

  it('lets read tokens read but not write', async () => {
    const token = await person.token('read')
    expect((await withToken(token, 'GET', '/me')).statusCode).toBe(200)
    expect((await withToken(token, 'PATCH', '/me', { settings: { theme: 'dark' } })).statusCode).toBe(403)
    const other = await person.ok('POST', '/me/tokens', { name: 'Other', scope: 'read', expiresInDays: 1 })
    expect((await withToken(token, 'DELETE', `/me/tokens/${other.id}`)).statusCode).toBe(403)
  })

  it('refuses expired, unknown and malformed tokens without falling back to the cookie', async () => {
    const token = await person.token('write')
    await app.ctx.db
      .updateTable('api_tokens')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where('user_id', '=', person.id)
      .execute()
    expect((await withToken(token, 'GET', '/me')).statusCode).toBe(401)
    expect((await withToken('twp_unknown', 'GET', '/me')).statusCode).toBe(401)
    const mixed = await app.http.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { cookie: person.cookie, authorization: 'Basic abc' },
    })
    expect(mixed.statusCode).toBe(401)
  })

  it('finds people and groups for pickers, with email addresses only for administrators', async () => {
    const admin = await app.user('Alex Picker', { admin: true })
    const target = await app.user('Zoe Findme')
    const disabled = await app.user('Zoe Gone')
    await app.ctx.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', disabled.id).execute()
    const found = await person.ok('GET', '/users?query=zoe')
    expect(found).toEqual([{ id: target.id, name: 'Zoe Findme', kind: 'person', avatarUrl: null, email: null }])
    // Searching by email would reveal addresses, so it is only for administrators.
    expect(await person.ok('GET', '/users?query=zoe.findme@')).toEqual([])
    expect((await admin.ok('GET', '/users?query=zoe.findme@'))[0]).toMatchObject({ email: 'zoe.findme@example.com' })
    const byId = await person.ok('GET', `/users?ids=${target.id},${disabled.id},not-an-id,${newId()}`)
    expect(byId.map((u: { id: string }) => u.id).sort()).toEqual([target.id, disabled.id].sort())
    expect(await person.ok('GET', '/users?query=%25')).toEqual([])

    const group = await app.group('Pickable people')
    await app.ctx.db
      .insertInto('group_members')
      .values({ group_id: group, user_id: target.id, source: 'manual' })
      .execute()
    expect(await person.ok('GET', '/groups?query=pickable')).toEqual([
      { id: group, name: 'Pickable people', memberCount: 1 },
    ])
    expect((await app.http.inject({ method: 'GET', url: '/api/v1/users' })).statusCode).toBe(401)
  })
})
