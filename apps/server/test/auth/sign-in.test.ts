import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { safeReturnTo } from '../../src/auth/index.ts'
import type { DomainEvent } from '../../src/core/events.ts'
import { sha256 } from '../../src/core/ids.ts'
import { type DevProvider, startDevProvider, TEST_PEOPLE } from '../../src/dev/provider.ts'
import { createTestApp, type TestApp } from '../harness.ts'
import { underWay, waitForLocks } from '../locks.ts'
import { Browser } from './browser.ts'

const PUBLIC_URL = 'http://localhost:3000'

describe('sign-in with OpenID Connect', () => {
  let provider: DevProvider
  let app: TestApp
  const events: DomainEvent[] = []

  beforeAll(async () => {
    provider = await startDevProvider({
      clientId: 'test',
      redirectUris: [`${PUBLIC_URL}/api/v1/auth/callback`],
      postLogoutRedirectUris: [`${PUBLIC_URL}/sign-in`],
      people: [
        ...TEST_PEOPLE,
        { id: 'many', name: 'Max Many', email: 'max@example.com', extraClaims: overflow() },
        { id: 'unverified', name: 'Una Unverified', email: 'una@example.com', emailVerified: false, groups: [] },
        {
          id: 'silent',
          name: 'Sila Silent',
          email: 'sila@example.com',
          groups: [],
          extraClaims: { email_verified: undefined },
        },
        { id: 'verified', name: 'Vera Verified', email: 'vera@example.com', groups: [] },
        { id: 'late', name: 'Lea Late', email: 'lea@example.com', groups: ['short-lived'] },
      ],
    })
    app = await createTestApp({
      config: {
        OIDC_ISSUER: provider.issuer,
        ADMIN_GROUPS: 'twigpage-admins',
        ADMIN_USERS: 'una@example.com,VERA@example.com,sila@example.com',
      },
    })
    app.ctx.bus.on('access.changed', (event) => void events.push(event))
  })
  afterAll(async () => {
    await app?.close()
    await provider?.close()
  })

  function overflow() {
    return { _claim_names: { groups: 'src1' }, _claim_sources: { src1: { endpoint: 'https://example.com/groups' } } }
  }

  const me = async (browser: Browser) => browser.api('GET', '/me')

  it('signs in, creates the person and sends them back where they started', async () => {
    const browser = new Browser(app, provider.issuer)
    expect(await browser.signIn('ben', '/p/123?tab=history#top')).toBe('/p/123?tab=history#top')
    const reply = await me(browser)
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({
      user: { name: 'Ben Editor', kind: 'person' },
      email: 'ben@example.com',
      isAdmin: false,
    })
    expect(reply.body.csrfToken).toMatch(/.{20,}/)
    expect(browser.appCookies.has('twigpage_login')).toBe(false)
    const row = await app.ctx.db.selectFrom('users').selectAll().where('subject', '=', 'ben').executeTakeFirstOrThrow()
    expect(row.issuer).toBe(provider.issuer)
  })

  it('makes members of the administrator groups administrators', async () => {
    const browser = new Browser(app, provider.issuer)
    await browser.signIn('ada')
    expect((await me(browser)).body.isAdmin).toBe(true)
    const audit = await app.ctx.db
      .selectFrom('audit_log')
      .select(['action', 'ip'])
      .where('action', '=', 'user.admin_granted')
      .execute()
    expect(audit.length).toBeGreaterThan(0)
    // Nobody is signed in yet when this is recorded, so the address the sign-in came from says most about it.
    expect(audit.map((entry) => entry.ip)).toContain('127.0.0.1')
  })

  it('counts an administrator email only when the provider confirms it', async () => {
    const una = new Browser(app, provider.issuer)
    await una.signIn('unverified')
    expect((await me(una)).body.isAdmin).toBe(false)
    // Without the claim it is unknown whether people can choose their address freely.
    const sila = new Browser(app, provider.issuer)
    await sila.signIn('silent')
    expect((await me(sila)).body).toMatchObject({ email: 'sila@example.com', isAdmin: false })
    const vera = new Browser(app, provider.issuer)
    await vera.signIn('verified')
    expect((await me(vera)).body.isAdmin).toBe(true)
  })

  it('matches people by issuer and subject, never by email', async () => {
    const { db } = app.ctx
    const other = await app.user('Cleo Elsewhere')
    await db
      .updateTable('users')
      .set({ email: 'cleo@example.com', issuer: 'https://other.example.com' })
      .where('id', '=', other.id)
      .execute()
    const browser = new Browser(app, provider.issuer)
    await browser.signIn('cleo')
    const body = (await me(browser)).body
    expect(body.user.id).not.toBe(other.id)
    expect(body.user.name).toBe('Cleo Reader')
    // A second sign-in finds the same account again.
    const again = new Browser(app, provider.issuer)
    await again.signIn('cleo')
    expect((await me(again)).body.user.id).toBe(body.user.id)
  })

  it('keeps the provider groups in step and leaves manual memberships alone', async () => {
    const { db } = app.ctx
    const engineering = await app.group('Engineering')
    const readers = await app.group('Readers')
    const manual = await app.group('Hand-picked')
    await db.updateTable('groups').set({ external_id: 'engineering' }).where('id', '=', engineering).execute()
    await db.updateTable('groups').set({ external_id: 'readers' }).where('id', '=', readers).execute()

    const browser = new Browser(app, provider.issuer)
    await browser.signIn('dan')
    const dan = (await me(browser)).body.user.id as string
    // Dan was in Readers through the provider and in Hand-picked by hand; the provider now names no group.
    await db
      .insertInto('group_members')
      .values([
        { group_id: readers, user_id: dan, source: 'provider' },
        { group_id: manual, user_id: dan, source: 'manual' },
      ])
      .execute()
    events.length = 0
    await browser.signIn('dan')
    const groups = async (userId: string) =>
      (await db.selectFrom('group_members').select(['group_id', 'source']).where('user_id', '=', userId).execute())
        .map((row) => `${row.group_id}:${row.source}`)
        .sort()
    expect(await groups(dan)).toEqual([`${manual}:manual`])
    await app.settle()
    expect(events.some((event) => event.type === 'access.changed' && event.data.userIds?.includes(dan))).toBe(true)

    const ben = new Browser(app, provider.issuer)
    await ben.signIn('ben')
    const benId = (await me(ben)).body.user.id as string
    expect(await groups(benId)).toEqual([`${engineering}:provider`])
  })

  it('keeps the memberships when the provider left the group claim out because there were too many', async () => {
    const { db } = app.ctx
    const group = await app.group('Large')
    await db.updateTable('groups').set({ external_id: 'large' }).where('id', '=', group).execute()
    const browser = new Browser(app, provider.issuer)
    await browser.signIn('many')
    const id = (await me(browser)).body.user.id as string
    await db.insertInto('group_members').values({ group_id: group, user_id: id, source: 'provider' }).execute()
    await browser.signIn('many')
    const rows = await db.selectFrom('group_members').select('group_id').where('user_id', '=', id).execute()
    expect(rows.map((r) => r.group_id)).toEqual([group])
  })

  it('signs in also when a group of the person is being deleted', async () => {
    const group = await app.group('Short-lived')
    await app.ctx.db.updateTable('groups').set({ external_id: 'short-lived' }).where('id', '=', group).execute()
    const commit = await underWay(app, ['delete from groups where id = $1', [group]])
    const browser = new Browser(app, provider.issuer)
    const signedIn = browser.signIn('late')
    await waitForLocks(app)
    await commit()
    await signedIn
    expect((await me(browser)).body.user.name).toBe('Lea Late')
  })

  it('gives a new session at every sign-in and ends the one sent along', async () => {
    const browser = new Browser(app, provider.issuer)
    await browser.signIn('ben')
    const first = browser.sessionCookie!
    await browser.signIn('ben')
    expect(browser.sessionCookie).not.toBe(first)
    const old = await app.ctx.db.selectFrom('sessions').select('id').where('token_hash', '=', sha256(first)).execute()
    expect(old).toEqual([])
  })

  it('refuses disabled accounts with a page of the web app', async () => {
    const browser = new Browser(app, provider.issuer)
    await browser.signIn('cleo')
    await app.ctx.db.updateTable('users').set({ disabled_at: new Date() }).where('subject', '=', 'cleo').execute()
    const fresh = new Browser(app, provider.issuer)
    expect(await fresh.signIn('cleo')).toBe('/sign-in?error=account_disabled')
    expect(fresh.sessionCookie).toBeUndefined()
    await app.ctx.db.updateTable('users').set({ disabled_at: null }).where('subject', '=', 'cleo').execute()
  })

  it('reports a cancelled sign-in', async () => {
    const browser = new Browser(app, provider.issuer)
    expect(await browser.signIn('cancel')).toBe('/sign-in?error=provider_denied')
  })

  it('refuses a changed state, a replay and a callback in another browser', async () => {
    const browser = new Browser(app, provider.issuer)
    const callback = await browser.startSignIn('ben')
    const url = new URL(callback)
    const forged = new URL(callback)
    forged.searchParams.set('state', 'forged')
    expect((await browser.app('GET', forged.href)).location).toBe('/sign-in?error=login_expired')

    const stranger = new Browser(app, provider.issuer)
    expect((await stranger.app('GET', url.href)).location).toBe('/sign-in?error=login_expired')
    // The stranger's attempt used it up, so the right browser cannot use it either: every attempt counts once.
    expect((await browser.app('GET', url.href)).location).toBe('/sign-in?error=login_expired')

    const second = await browser.startSignIn('ben')
    expect((await browser.app('GET', second)).location).toBe('/')
    expect((await browser.app('GET', second)).location).toBe('/sign-in?error=login_expired')
  })

  it('refuses an ID token with another nonce', async () => {
    const browser = new Browser(app, provider.issuer)
    const callback = await browser.startSignIn('ben')
    const state = new URL(callback).searchParams.get('state')!
    const { db } = app.ctx
    const row = await db
      .selectFrom('login_attempts')
      .selectAll()
      .where('state_hash', '=', sha256(state))
      .executeTakeFirstOrThrow()
    await db
      .updateTable('login_attempts')
      .set({ data: JSON.stringify({ ...row.data, nonce: 'another-nonce' }) })
      .where('state_hash', '=', sha256(state))
      .execute()
    expect((await browser.app('GET', callback)).location).toBe('/sign-in?error=sign_in_failed')
    expect(browser.sessionCookie).toBeUndefined()
  })

  it('refuses an expired attempt', async () => {
    const browser = new Browser(app, provider.issuer)
    const callback = await browser.startSignIn('ben')
    await app.ctx.db
      .updateTable('login_attempts')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .execute()
    expect((await browser.app('GET', callback)).location).toBe('/sign-in?error=login_expired')
  })

  it('sends people only to paths on this site', async () => {
    for (const evil of [
      'https://evil.example.com/',
      '//evil.example.com/x',
      '/\\evil.example.com',
      '\\\\evil.example.com',
      'javascript:alert(1)',
      '/%0d%0aSet-Cookie:x=1',
      '/\tevil',
      'evil',
    ]) {
      const target = safeReturnTo(evil)
      expect(new URL(target, 'https://twigpage.example.com').origin, evil).toBe('https://twigpage.example.com')
    }
    expect(safeReturnTo('/p/1?a=b#c')).toBe('/p/1?a=b#c')
    const browser = new Browser(app, provider.issuer)
    expect(await browser.signIn('ben', '//evil.example.com/steal')).toBe('/')
  })

  it('signs out here and offers the sign-out at the provider', async () => {
    const browser = new Browser(app, provider.issuer)
    await browser.signIn('ben')
    const { csrfToken } = (await me(browser)).body
    expect((await browser.api('POST', '/auth/logout')).status).toBe(403)
    const reply = await browser.api('POST', '/auth/logout', undefined, csrfToken)
    expect(reply.status).toBe(200)
    expect(reply.body.redirectUrl).toContain(provider.issuer)
    expect(reply.body.redirectUrl).toContain(encodeURIComponent(`${PUBLIC_URL}/sign-in`))
    expect(browser.sessionCookie).toBeUndefined()
    expect((await me(browser)).status).toBe(401)
  })

  it('limits sign-in attempts per address', async () => {
    const browser = new Browser(app, provider.issuer, '192.0.2.77')
    const login = () => browser.app('GET', '/api/v1/auth/login')
    const problem = '/sign-in?error=too_many_sign_ins'
    for (let i = 0; i < 30; i++) expect((await login()).location).toContain(provider.issuer)
    // The person sees the sign-in page with an explanation, not an answer for programs.
    const refused = await login()
    expect([refused.status, refused.location]).toEqual([302, problem])
    for (let i = 0; i < 30; i++) await browser.app('GET', '/api/v1/auth/callback?state=x')
    expect((await browser.app('GET', '/api/v1/auth/callback?state=x')).location).toBe(problem)
    // Another address is not affected.
    expect((await new Browser(app, provider.issuer, '192.0.2.78').app('GET', '/api/v1/auth/login')).status).toBe(302)
  })
})

describe('sign-in while the provider is down', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp({ config: { OIDC_ISSUER: 'http://127.0.0.1:9/nobody' } })
  })
  afterAll(() => app?.close())

  it('starts anyway and explains the problem on the sign-in page', async () => {
    const instance = await app.http.inject({ method: 'GET', url: '/api/v1/instance' })
    expect(instance.statusCode).toBe(200)
    expect(instance.json()).toMatchObject({ signInLabel: 'Sign in', schemaVersion: expect.any(Number) })
    const login = await app.http.inject({ method: 'GET', url: '/api/v1/auth/login' })
    expect(login.statusCode).toBe(302)
    expect(login.headers.location).toBe('/sign-in?error=provider_unavailable')
    const user = await app.user('Pat')
    const logout = await user.request('POST', '/auth/logout')
    expect(logout).toEqual({ status: 200, body: { redirectUrl: null } })
  })
})
