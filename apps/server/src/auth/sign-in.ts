import type { SignInError } from '@twigpage/schema/api'
import { sql } from 'kysely'
import type { Config } from '../config.ts'
import { systemActor } from '../core/actor.ts'
import { newId } from '../core/ids.ts'
import type { RunTransaction, Tx } from '../core/transaction.ts'
import { claimOverflowed, readClaim } from './oidc.ts'

/** What we take from the provider's claims. */
export interface Profile {
  issuer: string
  subject: string
  name: string
  email: string | null
  emailVerified: boolean
  /** Null: the provider left the claim out because there were too many groups. Keep the memberships then. */
  groups: string[] | null
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null)

export function profileFromClaims(
  config: Config,
  claims: Record<string, unknown>,
  log: { warn(data: object, message: string): void },
): Profile | null {
  const issuer = text(claims.iss)
  const subject = text(claims.sub)
  if (!issuer || !subject) return null
  const email = text(readClaim(claims, config.OIDC_CLAIM_EMAIL))
  const name =
    text(readClaim(claims, config.OIDC_CLAIM_NAME)) ?? text(claims.preferred_username) ?? email ?? 'Unnamed person'
  let groups: string[] | null
  const raw = readClaim(claims, config.OIDC_CLAIM_GROUPS)
  if (raw === undefined && claimOverflowed(claims, config.OIDC_CLAIM_GROUPS)) {
    log.warn(
      { subject, claim: config.OIDC_CLAIM_GROUPS },
      'The provider left out the group claim because of too many groups; group memberships stay as they were',
    )
    groups = null
  } else if (Array.isArray(raw)) {
    groups = [...new Set(raw.flatMap((value) => (typeof value === 'string' && value ? [value] : [])))]
  } else {
    groups = typeof raw === 'string' && raw ? [raw] : []
  }
  return {
    issuer,
    subject,
    name: name.slice(0, 200),
    email: email?.slice(0, 320) ?? null,
    // Without the claim nobody knows whether people can choose their address freely, so it counts as unverified,
    // unless the operator vouches for the provider.
    emailVerified:
      claims.email_verified === true ||
      claims.email_verified === 'true' ||
      (claims.email_verified === undefined && config.OIDC_TRUST_EMAIL),
    groups,
  }
}

/** Whether the address is listed as administrator but does not count, so that the log can say why. */
export function unverifiedAdminEmail(config: Config, profile: Profile): boolean {
  if (!profile.email || profile.emailVerified) return false
  const email = profile.email.toLowerCase()
  return config.ADMIN_USERS.some((entry) => entry.toLowerCase() === email) && !grantsAdmin(config, profile)
}

function grantsAdmin(config: Config, profile: Profile): boolean {
  if (config.ADMIN_USERS.includes(profile.subject)) return true
  const emails = config.ADMIN_USERS.map((entry) => entry.toLowerCase())
  if (profile.email && profile.emailVerified && emails.includes(profile.email.toLowerCase())) return true
  return profile.groups?.some((group) => config.ADMIN_GROUPS.includes(group)) ?? false
}

/** Brings the memberships with source `provider` in line with the group claim. Manual memberships stay. */
async function syncGroups(tx: Tx, userId: string, claimValues: readonly string[]): Promise<string[]> {
  const wanted = claimValues.length
    ? await tx.db
        .selectFrom('groups')
        .select('id')
        .where('external_id', 'in', [...claimValues])
        // Waits for somebody who is deleting a group. It is not found then, instead of making the sign-in fail.
        .orderBy('id')
        .forKeyShare()
        .execute()
    : []
  const wantedIds = new Set(wanted.map((group) => group.id))
  const current = await tx.db
    .selectFrom('group_members')
    .select(['group_id', 'source'])
    .where('user_id', '=', userId)
    .execute()
  const currentIds = new Set(current.map((row) => row.group_id))
  const added = [...wantedIds].filter((id) => !currentIds.has(id))
  const removed = current
    .filter((row) => row.source === 'provider' && !wantedIds.has(row.group_id))
    .map((row) => row.group_id)
  if (added.length)
    await tx.db
      .insertInto('group_members')
      .values(added.map((group_id) => ({ group_id, user_id: userId, source: 'provider' as const })))
      .onConflict((oc) => oc.doNothing())
      .execute()
  if (removed.length)
    await tx.db
      .deleteFrom('group_members')
      .where('user_id', '=', userId)
      .where('source', '=', 'provider')
      .where('group_id', 'in', removed)
      .execute()
  return [...added, ...removed]
}

export type SignInResult = { ok: true; userId: string } | { ok: false; error: SignInError }

/** Finds or creates the person by issuer and subject (never by email) and updates profile, groups and admin rights. */
export async function signIn(
  ctx: { config: Config; transaction: RunTransaction },
  profile: Profile,
  /** Where the sign-in came from, for the audit log. */
  ip: string | null = null,
): Promise<SignInResult> {
  return ctx.transaction({ ...systemActor('Sign-in'), ip }, async (tx) => {
    const user = await tx.db
      .insertInto('users')
      .values({
        id: newId(),
        issuer: profile.issuer,
        subject: profile.subject,
        name: profile.name,
        email: profile.email,
      })
      .onConflict((oc) =>
        oc
          .columns(['issuer', 'subject'])
          .doUpdateSet((eb) => ({ name: eb.ref('excluded.name'), email: eb.ref('excluded.email') })),
      )
      // xmax is 0 only for a row this statement inserted.
      .returning(['id', 'is_admin', 'disabled_at', sql<boolean>`xmax = 0`.as('inserted')])
      .executeTakeFirstOrThrow()
    if (user.disabled_at) return { ok: false, error: 'account_disabled' } as const
    if (user.inserted) await tx.audit('user.created', { kind: 'user', id: user.id }, { name: profile.name })

    // Configuration grants administration but never takes it away: administrators may also be named in the app.
    const becomesAdmin = !user.is_admin && grantsAdmin(ctx.config, profile)
    if (becomesAdmin) {
      await tx.db.updateTable('users').set({ is_admin: true }).where('id', '=', user.id).execute()
      await tx.audit('user.admin_granted', { kind: 'user', id: user.id }, { reason: 'configuration' })
    }
    const changed = profile.groups ? await syncGroups(tx, user.id, profile.groups) : []
    if (changed.length || becomesAdmin) await tx.emit('access.changed', { targetIds: changed, userIds: [user.id] })
    await tx.db.updateTable('users').set({ last_seen_at: new Date() }).where('id', '=', user.id).execute()
    return { ok: true, userId: user.id } as const
  })
}
