import { timingSafeEqual } from 'node:crypto'
import type { ApiToken, CreatedToken, TokenScope } from '@twigpage/schema/api'
import type { FastifyRequest } from 'fastify'
import type { Selectable } from 'kysely'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { AppError } from '../core/errors.ts'
import { newId, randomToken, sha256 } from '../core/ids.ts'
import type { Db } from '../db/index.ts'
import type { ApiTokensTable } from '../db/types.ts'

export const SESSION_COOKIE = 'twigpage_session'
export const TOKEN_PREFIX = 'twp_'
const DAY = 86_400_000
const TOUCH_AFTER = 60_000

export interface Authenticated {
  actor: Actor
  /** Only for sessions. */
  csrfToken: string | null
}

const unauthenticated = (message = 'Please sign in.') => new AppError('unauthenticated', message)

async function loadActor(db: Db, userId: string): Promise<Actor | null> {
  const user = await db
    .selectFrom('users')
    .select(['id', 'name', 'is_admin', 'disabled_at'])
    .where('id', '=', userId)
    .executeTakeFirst()
  if (!user || user.disabled_at) return null
  const groups = await db.selectFrom('group_members').select('group_id').where('user_id', '=', userId).execute()
  return {
    kind: 'user',
    userId: user.id,
    name: user.name,
    isAdmin: user.is_admin,
    groupIds: groups.map((g) => g.group_id),
    agent: false,
    scope: 'write',
    sessionId: null,
    tokenId: null,
  }
}

/** The actor for a person without a request, for example for the owner of a webhook. Null if the account is disabled. */
export const actorForUser = loadActor

export async function createSession(
  ctx: Pick<AppContext, 'db' | 'config'>,
  userId: string,
  userAgent: string | null,
): Promise<{ token: string; expiresAt: Date; id: string; csrfToken: string }> {
  const token = randomToken()
  const csrfToken = randomToken(24)
  const id = newId()
  const expiresAt = new Date(Date.now() + ctx.config.SESSION_DAYS * DAY)
  await ctx.db
    .insertInto('sessions')
    .values({
      id,
      token_hash: sha256(token),
      user_id: userId,
      csrf_token: csrfToken,
      user_agent: userAgent?.slice(0, 500) ?? null,
      expires_at: expiresAt,
    })
    .execute()
  return { token, expiresAt, id, csrfToken }
}

export async function authenticateSession(
  ctx: Pick<AppContext, 'db' | 'config'>,
  token: string,
): Promise<Authenticated | null> {
  const session = await ctx.db
    .selectFrom('sessions')
    .selectAll()
    .where('token_hash', '=', sha256(token))
    .executeTakeFirst()
  const now = Date.now()
  if (!session || session.expires_at.getTime() < now) return null
  if (session.last_seen_at.getTime() + ctx.config.SESSION_IDLE_DAYS * DAY < now) return null
  const actor = await loadActor(ctx.db, session.user_id)
  if (!actor) return null
  if (session.last_seen_at.getTime() + TOUCH_AFTER < now) {
    await ctx.db
      .updateTable('sessions')
      .set({ last_seen_at: new Date(now) })
      .where('id', '=', session.id)
      .execute()
    await ctx.db
      .updateTable('users')
      .set({ last_seen_at: new Date(now) })
      .where('id', '=', session.user_id)
      .execute()
  }
  return { actor: { ...actor, sessionId: session.id }, csrfToken: session.csrf_token }
}

export async function authenticateToken(ctx: Pick<AppContext, 'db'>, token: string): Promise<Authenticated | null> {
  if (!token.startsWith(TOKEN_PREFIX)) return null
  const row = await ctx.db
    .selectFrom('api_tokens')
    .selectAll()
    .where('token_hash', '=', sha256(token))
    .executeTakeFirst()
  const now = Date.now()
  if (!row || row.revoked_at || row.expires_at.getTime() < now) return null
  const actor = await loadActor(ctx.db, row.user_id)
  if (!actor) return null
  if (!row.last_used_at || row.last_used_at.getTime() + TOUCH_AFTER < now)
    await ctx.db
      .updateTable('api_tokens')
      .set({ last_used_at: new Date(now) })
      .where('id', '=', row.id)
      .execute()
  return { actor: { ...actor, agent: true, scope: row.scope, tokenId: row.id }, csrfToken: null }
}

const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(sha256(a)), Buffer.from(sha256(b))]
  return timingSafeEqual(x, y)
}

/** Finds out who sends a request. Null without valid credentials. */
export async function authenticateRequest(ctx: AppContext, request: FastifyRequest): Promise<Authenticated | null> {
  const header = request.headers.authorization
  // A request with a token never falls back to the cookie.
  if (header !== undefined) {
    const token = /^Bearer (\S+)$/.exec(header)?.[1]
    const result = token ? await authenticateToken(ctx, token) : null
    if (!result) throw unauthenticated('The access token is not valid.')
    return result
  }
  const cookie = request.cookies[SESSION_COOKIE]
  return cookie ? authenticateSession(ctx, cookie) : null
}

/** A changing request with a cookie needs the CSRF token and, if the browser sends one, our own origin. */
export function checkCsrf(ctx: Pick<AppContext, 'config'>, request: FastifyRequest, auth: Authenticated): void {
  if (auth.csrfToken === null || ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return
  const origin = request.headers.origin
  const header = request.headers['x-csrf-token']
  if (origin !== undefined && origin !== new URL(ctx.config.PUBLIC_URL).origin)
    throw new AppError('forbidden', 'Request from another website.')
  if (typeof header !== 'string' || !same(header, auth.csrfToken))
    throw new AppError('forbidden', 'Security token is missing. Please reload the page.')
}

/** Whether the credentials of an actor still work: session or token not ended, account not disabled. */
export async function credentialsValid(ctx: Pick<AppContext, 'db' | 'config'>, actor: Actor): Promise<boolean> {
  if (actor.kind === 'system' || !actor.userId) return true
  const now = new Date()
  const user = await ctx.db
    .selectFrom('users')
    .select('id')
    .where('id', '=', actor.userId)
    .where('disabled_at', 'is', null)
    .executeTakeFirst()
  if (!user) return false
  if (actor.tokenId) {
    const token = await ctx.db
      .selectFrom('api_tokens')
      .select('id')
      .where('id', '=', actor.tokenId)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .executeTakeFirst()
    return token !== undefined
  }
  if (actor.sessionId) {
    const session = await ctx.db
      .selectFrom('sessions')
      .select('id')
      .where('id', '=', actor.sessionId)
      .where('expires_at', '>', now)
      .where('last_seen_at', '>', new Date(now.getTime() - ctx.config.SESSION_IDLE_DAYS * DAY))
      .executeTakeFirst()
    return session !== undefined
  }
  return false
}

/** Ends sessions of a person. Returns how many were ended. */
export async function endSessions(db: Db, userId: string): Promise<number> {
  const result = await db.deleteFrom('sessions').where('user_id', '=', userId).executeTakeFirst()
  return Number(result.numDeletedRows)
}

export async function endSession(db: Db, sessionId: string): Promise<void> {
  await db.deleteFrom('sessions').where('id', '=', sessionId).execute()
}

/** Revokes every active token of a user. */
export async function revokeTokens(db: Db, userId: string): Promise<number> {
  const result = await db
    .updateTable('api_tokens')
    .set({ revoked_at: new Date() })
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .executeTakeFirst()
  return Number(result.numUpdatedRows)
}

type TokenRow = Selectable<ApiTokensTable>

export const toApiToken = (row: TokenRow): ApiToken => ({
  id: row.id,
  name: row.name,
  prefix: row.prefix,
  scope: row.scope,
  createdAt: row.created_at.toISOString(),
  expiresAt: row.expires_at.toISOString(),
  lastUsedAt: row.last_used_at?.toISOString() ?? null,
})

/** Tokens of a user that still work, newest first. */
export async function listTokens(db: Db, userId: string): Promise<ApiToken[]> {
  const rows = await db
    .selectFrom('api_tokens')
    .selectAll()
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', new Date())
    .orderBy('created_at', 'desc')
    .execute()
  return rows.map(toApiToken)
}

/**
 * Creates a token. Only a person in a browser session may do that: a stolen token must not be able to mint more tokens
 * that outlive its own revocation.
 */
export async function issueToken(
  db: Db,
  actor: Actor,
  userId: string,
  input: { name: string; scope: TokenScope; expiresInDays: number },
): Promise<CreatedToken> {
  if (!actor.sessionId || actor.tokenId) throw new AppError('forbidden', 'Tokens can only be created when signed in.')
  const token = TOKEN_PREFIX + randomToken()
  const row = await db
    .insertInto('api_tokens')
    .values({
      id: newId(),
      user_id: userId,
      name: input.name,
      token_hash: sha256(token),
      prefix: token.slice(0, TOKEN_PREFIX.length + 6),
      scope: input.scope,
      created_by: actor.userId!,
      expires_at: new Date(Date.now() + input.expiresInDays * DAY),
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  return { ...toApiToken(row), token }
}

/** Revokes one token of a user and returns its name. Null if there is no such active token. */
export async function revokeToken(db: Db, userId: string, tokenId: string): Promise<string | null> {
  const revoked = await db
    .updateTable('api_tokens')
    .set({ revoked_at: new Date() })
    .where('id', '=', tokenId)
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .returning('name')
    .executeTakeFirst()
  return revoked?.name ?? null
}

/** Days that tokens stay after their end, for questions about them. Their names stay in the audit log. */
const TOKEN_DAYS = 30

/** Removes sessions and sign-in attempts that can no longer be used, and tokens that ended a while ago. */
export async function removeExpired(ctx: Pick<AppContext, 'db' | 'config'>): Promise<void> {
  const now = new Date()
  await ctx.db
    .deleteFrom('sessions')
    .where((eb) =>
      eb.or([
        eb('expires_at', '<', now),
        eb('last_seen_at', '<', new Date(now.getTime() - ctx.config.SESSION_IDLE_DAYS * DAY)),
      ]),
    )
    .execute()
  await ctx.db.deleteFrom('login_attempts').where('expires_at', '<', now).execute()
  const ended = new Date(now.getTime() - TOKEN_DAYS * DAY)
  await ctx.db
    .deleteFrom('api_tokens')
    .where((eb) => eb.or([eb('expires_at', '<', ended), eb('revoked_at', '<', ended)]))
    .execute()
}
