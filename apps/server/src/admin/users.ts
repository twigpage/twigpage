import type { AdminUser } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { endSessions, revokeTokens } from '../auth/sessions.ts'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { badRequest, conflict, notFound } from '../core/errors.ts'
import { newId } from '../core/ids.ts'
import type { Db } from '../db/index.ts'

/** Serialises changes that could remove the last administrator, so that two of them cannot cross. */
const ADMIN_LOCK = 7_318_240_010

const userColumns = (db: Db) =>
  db
    .selectFrom('users')
    .select([
      'users.id',
      'users.name',
      'users.kind',
      'users.avatar_url',
      'users.email',
      'users.is_admin',
      'users.disabled_at',
      'users.created_at',
      'users.last_seen_at',
      'users.owner_id',
      sql<
        string[]
      >`coalesce((select array_agg(group_id order by group_id) from group_members where user_id = users.id), '{}')`.as(
        'group_ids',
      ),
    ])

type UserRow = Awaited<ReturnType<ReturnType<typeof userColumns>['executeTakeFirstOrThrow']>>

const toAdminUser = (row: UserRow): AdminUser => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  avatarUrl: row.avatar_url,
  email: row.email,
  isAdmin: row.is_admin,
  disabled: row.disabled_at !== null,
  createdAt: row.created_at.toISOString(),
  lastSeenAt: row.last_seen_at?.toISOString() ?? null,
  ownerId: row.owner_id,
  groupIds: row.group_ids,
})

const likePattern = (query: string) => `%${query.replaceAll(/[\\%_]/g, (c) => `\\${c}`)}%`

export async function listUsers(
  db: Db,
  filter: { query?: string | undefined; kind?: 'person' | 'service' | undefined },
): Promise<AdminUser[]> {
  let select = userColumns(db).orderBy('users.name').orderBy('users.id').limit(1000)
  if (filter.kind) select = select.where('users.kind', '=', filter.kind)
  if (filter.query) {
    const pattern = likePattern(filter.query)
    select = select.where((eb) => eb.or([eb('users.name', 'ilike', pattern), eb('users.email', 'ilike', pattern)]))
  }
  return (await select.execute()).map(toAdminUser)
}

export async function getUser(db: Db, userId: string): Promise<AdminUser> {
  const row = await userColumns(db).where('users.id', '=', userId).executeTakeFirst()
  if (!row) throw notFound('User')
  return toAdminUser(row)
}

export async function updateUser(
  ctx: AppContext,
  actor: Actor,
  userId: string,
  change: { isAdmin?: boolean | undefined; disabled?: boolean | undefined; name?: string | undefined },
): Promise<AdminUser> {
  await ctx.transaction(actor, async (tx) => {
    await sql`select pg_advisory_xact_lock(${ADMIN_LOCK})`.execute(tx.db)
    const user = await tx.db
      .selectFrom('users')
      .select(['id', 'kind', 'name', 'is_admin', 'disabled_at'])
      .where('id', '=', userId)
      .forUpdate()
      .executeTakeFirst()
    if (!user) throw notFound('User')
    const isAdmin = change.isAdmin ?? user.is_admin
    const disabled = change.disabled ?? user.disabled_at !== null
    const wasActiveAdmin = user.kind === 'person' && user.is_admin && user.disabled_at === null
    if (wasActiveAdmin && (!isAdmin || disabled)) {
      const others = await tx.db
        .selectFrom('users')
        .select('id')
        .where('kind', '=', 'person')
        .where('is_admin', '=', true)
        .where('disabled_at', 'is', null)
        .where('id', '<>', userId)
        .limit(1)
        .execute()
      if (others.length === 0)
        throw conflict('At least one active administrator must remain. Make somebody else an administrator first.')
    }
    if (change.name !== undefined && change.name !== user.name) {
      if (user.kind === 'person') throw badRequest('Names of people come from the sign-in provider.')
      await tx.db.updateTable('users').set({ name: change.name }).where('id', '=', userId).execute()
      await tx.audit('user.renamed', { kind: 'user', id: userId }, { from: user.name, to: change.name })
    }
    let accessChanged = false
    if (isAdmin !== user.is_admin) {
      await tx.db.updateTable('users').set({ is_admin: isAdmin }).where('id', '=', userId).execute()
      await tx.audit(isAdmin ? 'user.admin_granted' : 'user.admin_revoked', { kind: 'user', id: userId })
      accessChanged = true
    }
    if (disabled !== (user.disabled_at !== null)) {
      await tx.db
        .updateTable('users')
        .set({ disabled_at: disabled ? new Date() : null })
        .where('id', '=', userId)
        .execute()
      if (disabled) {
        // A disabled account must not keep working through a session or token that already exists.
        const sessions = await endSessions(tx.db, userId)
        const tokens = await revokeTokens(tx.db, userId)
        await tx.audit('user.disabled', { kind: 'user', id: userId }, { sessions, tokens })
      } else {
        await tx.audit('user.enabled', { kind: 'user', id: userId })
      }
      accessChanged = true
    }
    if (accessChanged) await tx.emit('access.changed', { targetIds: [], userIds: [userId] })
  })
  return getUser(ctx.db, userId)
}

export async function endUserSessions(ctx: AppContext, actor: Actor, userId: string): Promise<void> {
  await ctx.transaction(actor, async (tx) => {
    const user = await tx.db.selectFrom('users').select('id').where('id', '=', userId).executeTakeFirst()
    if (!user) throw notFound('User')
    const sessions = await endSessions(tx.db, userId)
    await tx.audit('user.sessions_ended', { kind: 'user', id: userId }, { sessions })
    await tx.emit('access.changed', { targetIds: [], userIds: [userId] })
  })
}

export async function createServiceAccount(ctx: AppContext, actor: Actor, name: string): Promise<AdminUser> {
  const id = newId()
  await ctx.transaction(actor, async (tx) => {
    await tx.db.insertInto('users').values({ id, kind: 'service', name, owner_id: actor.userId }).execute()
    await tx.audit('user.service_account_created', { kind: 'user', id }, { name })
  })
  return getUser(ctx.db, id)
}

/** Tokens of others may only be managed for service accounts: a person's tokens are their own business. */
export async function requireServiceAccount(db: Db, userId: string): Promise<void> {
  const user = await db
    .selectFrom('users')
    .select('id')
    .where('id', '=', userId)
    .where('kind', '=', 'service')
    .executeTakeFirst()
  if (!user) throw notFound('Service account')
}
