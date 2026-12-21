import { SCHEMA_VERSION } from '@twigpage/schema'
import {
  ApiToken,
  CreatedToken,
  CreateToken,
  GroupQuery,
  Id,
  InstanceInfo,
  LogoutResult,
  Me,
  Ok,
  PickerGroup,
  PickerUser,
  type SignInError,
  UpdateMe,
  UserQuery,
  UserSettings,
} from '@twigpage/schema/api'
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify'
import { sql } from 'kysely'
import * as client from 'openid-client'
import { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import { clientAddress } from '../core/address.ts'
import { nameOf } from '../core/audit-names.ts'
import { AppError, notFound } from '../core/errors.ts'
import { randomToken, sha256 } from '../core/ids.ts'
import { removeOldKeys } from '../core/repeated.ts'
import type { Routes } from '../core/routes.ts'
import { createProvider, ProviderUnavailable } from './oidc.ts'
import {
  createSession,
  endSession,
  issueToken,
  listTokens,
  removeExpired,
  revokeToken,
  SESSION_COOKIE,
} from './sessions.ts'
import { profileFromClaims, signIn, unverifiedAdminEmail } from './sign-in.ts'

export const LOGIN_COOKIE = 'twigpage_login'
const LOGIN_MINUTES = 10
/** Sign-in requests per minute and address. Each one costs a database row and a request to the provider. */
export const SIGN_IN_RATE_LIMIT = 30
const signInLimit = {
  max: SIGN_IN_RATE_LIMIT,
  timeWindow: 60_000,
  keyGenerator: (request: FastifyRequest) => request.ip,
  // The general limit only counts tokens; sign-in counts every request.
  allowList: () => false,
}

declare const __TWIGPAGE_VERSION__: string | undefined
/** Set by the build; `development` when the server runs from source. */
export const VERSION = typeof __TWIGPAGE_VERSION__ === 'string' ? __TWIGPAGE_VERSION__ : 'development'

/**
 * Only paths on this site, so that the sign-in cannot be used to send people elsewhere. `//host` and `/\host` are
 * addresses of other sites in browsers.
 */
export function safeReturnTo(value: string | undefined): string {
  if (!value?.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/'
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return '/'
  const url = new URL(value, 'http://site.invalid')
  if (url.origin !== 'http://site.invalid') return '/'
  // Dot segments collapse: `/.//host` becomes `//host`, which browsers read as another site.
  if (/^\/[/\\]/.test(url.pathname)) return '/'
  return `${url.pathname}${url.search}${url.hash}`
}

/** Refuses changes through tokens with the scope `read`. */
export function requireWrite(actor: Actor): void {
  if (actor.scope === 'read') throw new AppError('forbidden', 'This token may only read.')
}

const likePattern = (query: string) => `%${query.replaceAll(/[\\%_]/g, (c) => `\\${c}`)}%`

export const routes: Routes = (api, ctx) => {
  const { config, db } = ctx
  const provider = createProvider(config)
  const secure = config.PUBLIC_URL.startsWith('https:')
  const redirectUri = `${config.PUBLIC_URL}/api/v1/auth/callback`
  const failed = (reply: FastifyReply, code: SignInError) =>
    reply
      .header('cache-control', 'no-store')
      .clearCookie(LOGIN_COOKIE, { path: '/api/v1/auth' })
      .redirect(`/sign-in?error=${code}`)
  /** People see these answers in their browser, so the limit leads back to the sign-in page as well. */
  const limited = (error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
    if (error.statusCode !== 429) return reply.send(error)
    request.log.warn({ ip: request.ip }, 'Too many sign-ins from one address')
    return failed(reply, 'too_many_sign_ins')
  }

  const cleanUp = async () => {
    await removeExpired(ctx)
    await removeOldKeys(db)
  }
  ctx.jobs.define('auth.cleanup', cleanUp, { schedule: '23 * * * *' })

  api.get(
    '/auth/login',
    {
      config: { public: true, rateLimit: signInLimit },
      errorHandler: limited,
      schema: { querystring: z.object({ returnTo: z.string().max(2000).optional() }) },
    },
    async (request, reply) => {
      let configuration: client.Configuration
      try {
        configuration = await provider.configuration()
      } catch (error) {
        request.log.warn({ err: error }, 'Sign-in provider unavailable')
        return failed(reply, 'provider_unavailable')
      }
      const state = client.randomState()
      const nonce = client.randomNonce()
      const verifier = client.randomPKCECodeVerifier()
      // Reusing the cookie keeps sign-ins in two tabs of the same browser working.
      const existing = request.cookies[LOGIN_COOKIE]
      const binding = existing && /^[\w-]{43}$/.test(existing) ? existing : randomToken()
      await db
        .insertInto('login_attempts')
        .values({
          state_hash: sha256(state),
          data: JSON.stringify({
            nonce,
            verifier,
            returnTo: safeReturnTo(request.query.returnTo),
            browser: sha256(binding),
          }),
          expires_at: new Date(Date.now() + LOGIN_MINUTES * 60_000),
        })
        .execute()
      const url = client.buildAuthorizationUrl(configuration, {
        redirect_uri: redirectUri,
        scope: config.OIDC_SCOPES,
        state,
        nonce,
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
      })
      return reply
        .header('cache-control', 'no-store')
        .setCookie(LOGIN_COOKIE, binding, {
          httpOnly: true,
          sameSite: 'lax',
          secure,
          path: '/api/v1/auth',
          maxAge: LOGIN_MINUTES * 60,
        })
        .redirect(url.href)
    },
  )

  api.get(
    '/auth/callback',
    {
      config: { public: true, rateLimit: signInLimit },
      errorHandler: limited,
      schema: {
        querystring: z.object({ state: z.string().max(1000).optional(), error: z.string().max(200).optional() }),
      },
    },
    async (request, reply) => {
      const { state, error } = request.query
      if (!state) return failed(reply, 'login_expired')
      // Deleting it here makes every attempt usable once, also when two requests arrive together.
      const attempt = await db
        .deleteFrom('login_attempts')
        .where('state_hash', '=', sha256(state))
        .returning(['data', 'expires_at'])
        .executeTakeFirst()
      const data = attempt?.data as { nonce: string; verifier: string; returnTo: string; browser: string } | undefined
      const binding = request.cookies[LOGIN_COOKIE]
      if (
        !attempt ||
        !data ||
        attempt.expires_at.getTime() < Date.now() ||
        !binding ||
        sha256(binding) !== data.browser
      )
        return failed(reply, 'login_expired')
      if (error) {
        request.log.info({ error }, 'Sign-in refused by the provider')
        return failed(reply, 'provider_denied')
      }
      let claims: Record<string, unknown>
      try {
        const configuration = await provider.configuration()
        const currentUrl = new URL(redirectUri)
        currentUrl.search = new URL(request.url, 'http://site.invalid').search
        const tokens = await client.authorizationCodeGrant(configuration, currentUrl, {
          pkceCodeVerifier: data.verifier,
          expectedState: state,
          expectedNonce: data.nonce,
          idTokenExpected: true,
        })
        claims = { ...tokens.claims() }
        const wanted = [config.OIDC_CLAIM_NAME, config.OIDC_CLAIM_EMAIL, config.OIDC_CLAIM_GROUPS]
        const missing = wanted.some((name) => !(name.split('.')[0]! in claims))
        if (missing && configuration.serverMetadata().userinfo_endpoint) {
          const info = await client.fetchUserInfo(configuration, tokens.access_token, String(claims.sub))
          // The ID token decides who it is; the user info only adds what is missing.
          claims = { ...info, ...claims }
        }
      } catch (err) {
        if (err instanceof ProviderUnavailable || (err instanceof TypeError && /fetch/i.test(err.message))) {
          request.log.warn({ err }, 'Sign-in provider unavailable')
          return failed(reply, 'provider_unavailable')
        }
        request.log.warn({ err }, 'Sign-in failed')
        return failed(reply, 'sign_in_failed')
      }
      const profile = profileFromClaims(config, claims, request.log)
      if (!profile) return failed(reply, 'sign_in_failed')
      if (unverifiedAdminEmail(ctx.config, profile))
        request.log.warn(
          { subject: profile.subject },
          'This address is listed in ADMIN_USERS, but the provider does not confirm it (email_verified). ' +
            'List the subject instead, or set OIDC_TRUST_EMAIL if addresses at this provider can be trusted',
        )
      const result = await signIn(ctx, profile, clientAddress(request.ip))
      if (!result.ok) return failed(reply, result.error)

      // A new session at every sign-in: a session id somebody planted before the sign-in is worthless afterwards.
      const previous = request.cookies[SESSION_COOKIE]
      if (previous) await db.deleteFrom('sessions').where('token_hash', '=', sha256(previous)).execute()
      const session = await createSession(ctx, result.userId, request.headers['user-agent'] ?? null)
      return reply
        .header('cache-control', 'no-store')
        .clearCookie(LOGIN_COOKIE, { path: '/api/v1/auth' })
        .setCookie(SESSION_COOKIE, session.token, {
          httpOnly: true,
          sameSite: 'lax',
          secure,
          path: '/',
          expires: session.expiresAt,
        })
        .redirect(data.returnTo)
    },
  )

  api.post(
    '/auth/logout',
    { config: { public: true }, schema: { response: { 200: LogoutResult } } },
    async (request, reply) => {
      // Public, so that an expired session can still clear its cookie. A valid session has passed the CSRF check.
      const actor = request.actor as Actor | null
      if (actor?.tokenId) throw new AppError('bad_request', 'Tokens do not sign out. Revoke the token instead.')
      if (actor?.sessionId) {
        await endSession(db, actor.sessionId)
        await ctx.transaction(actor, (tx) => tx.emit('access.changed', { targetIds: [], userIds: [actor.userId!] }))
      }
      reply.clearCookie(SESSION_COOKIE, { path: '/' })
      let redirectUrl: string | null = null
      try {
        const configuration = await provider.configuration()
        if (configuration.serverMetadata().end_session_endpoint)
          redirectUrl = client.buildEndSessionUrl(configuration, {
            client_id: config.OIDC_CLIENT_ID,
            post_logout_redirect_uri: `${config.PUBLIC_URL}/sign-in`,
          }).href
      } catch (error) {
        // Signing out here has worked; the provider's session simply stays.
        request.log.warn({ err: error }, 'Sign-in provider unavailable at sign-out')
      }
      return { redirectUrl }
    },
  )

  api.get('/instance', { config: { public: true }, schema: { response: { 200: InstanceInfo } } }, async () => ({
    name: config.INSTANCE_NAME,
    logoUrl: config.INSTANCE_LOGO_URL || null,
    accentColor: config.INSTANCE_ACCENT_COLOR || null,
    signInLabel: config.OIDC_LABEL,
    defaultLocale: config.DEFAULT_LOCALE,
    schemaVersion: SCHEMA_VERSION,
    version: VERSION,
    maxUploadBytes: config.MAX_UPLOAD_MB * 1024 * 1024,
    sourceUrl: config.SOURCE_URL,
  }))

  const me = async (request: FastifyRequest): Promise<Me> => {
    const user = await db
      .selectFrom('users')
      .select(['id', 'name', 'kind', 'avatar_url', 'email', 'is_admin', 'settings'])
      .where('id', '=', request.actor.userId!)
      .executeTakeFirstOrThrow()
    return {
      user: { id: user.id, name: user.name, kind: user.kind, avatarUrl: user.avatar_url },
      email: user.email,
      isAdmin: user.is_admin,
      settings: UserSettings.parse(user.settings),
      csrfToken: request.csrfToken ?? '',
    }
  }
  api.get('/me', { schema: { response: { 200: Me } } }, me)
  api.patch('/me', { schema: { body: UpdateMe, response: { 200: Me } } }, async (request) => {
    requireWrite(request.actor)
    const changes = Object.fromEntries(Object.entries(request.body.settings).filter(([, v]) => v !== undefined))
    await db
      .updateTable('users')
      .set({ settings: sql`settings || ${JSON.stringify(changes)}::jsonb` })
      .where('id', '=', request.actor.userId!)
      .execute()
    return me(request)
  })

  api.get('/me/tokens', { schema: { response: { 200: z.array(ApiToken) } } }, async (request) =>
    listTokens(db, request.actor.userId!),
  )
  api.post('/me/tokens', { schema: { body: CreateToken, response: { 201: CreatedToken } } }, async (request, reply) => {
    const created = await issueToken(db, request.actor, request.actor.userId!, request.body)
    await ctx.transaction(request.actor, async (tx) =>
      tx.audit(
        'token.created',
        { kind: 'token', id: created.id },
        {
          userId: request.actor.userId,
          userName: await nameOf(tx.db, 'user', request.actor.userId!),
          name: created.name,
          scope: created.scope,
        },
      ),
    )
    return reply.status(201).send(created)
  })
  api.delete('/me/tokens/:id', { schema: { params: z.object({ id: Id }), response: { 200: Ok } } }, async (request) => {
    requireWrite(request.actor)
    const name = await revokeToken(db, request.actor.userId!, request.params.id)
    if (name === null) throw notFound('Token')
    await ctx.transaction(request.actor, async (tx) =>
      tx.audit(
        'token.revoked',
        { kind: 'token', id: request.params.id },
        { userId: request.actor.userId, userName: await nameOf(tx.db, 'user', request.actor.userId!), name },
      ),
    )
    return { ok: true as const }
  })

  api.get('/users', { schema: { querystring: UserQuery, response: { 200: z.array(PickerUser) } } }, async (request) => {
    const { query, name, ids } = request.query
    const admin = request.actor.isAdmin
    let select = db.selectFrom('users').select(['id', 'name', 'kind', 'avatar_url', 'email'])
    if (ids !== undefined) {
      const list = ids
        .split(',')
        .filter((id) => Id.safeParse(id).success)
        .slice(0, 200)
      if (list.length === 0) return []
      select = select.where('id', 'in', list)
    } else if (name) {
      select = select.where(sql<boolean>`lower(name) = lower(${name})`).orderBy('id').limit(20)
    } else {
      select = select.where('disabled_at', 'is', null)
      // The full name first: for `Lee` there may be more people called `Leeson` than the list holds.
      if (query) select = select.orderBy(sql`lower(name) = lower(${query})`, 'desc')
      select = select.orderBy('name').limit(20)
      if (query) {
        const pattern = likePattern(query)
        // Only administrators may find people by email, otherwise the search would reveal addresses.
        select = select.where((eb) =>
          admin ? eb.or([eb('name', 'ilike', pattern), eb('email', 'ilike', pattern)]) : eb('name', 'ilike', pattern),
        )
      }
    }
    const rows = await select.execute()
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      avatarUrl: row.avatar_url,
      email: admin ? row.email : null,
    }))
  })

  api.get(
    '/groups',
    { schema: { querystring: GroupQuery, response: { 200: z.array(PickerGroup) } } },
    async (request) => {
      let select = db
        .selectFrom('groups')
        .select((eb) => [
          'groups.id',
          'groups.name',
          eb
            .selectFrom('group_members')
            .select(eb.fn.countAll<number>().as('n'))
            .whereRef('group_members.group_id', '=', 'groups.id')
            .as('memberCount'),
        ])
        .orderBy('groups.name')
        .limit(20)
      if (request.query.query) select = select.where('groups.name', 'ilike', likePattern(request.query.query))
      const rows = await select.execute()
      return rows.map((row) => ({ id: row.id, name: row.name, memberCount: Number(row.memberCount ?? 0) }))
    },
  )
}
