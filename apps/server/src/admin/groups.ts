import type { Group, GroupMember } from '@twigpage/schema/api'
import { sql } from 'kysely'
import type { Actor } from '../core/actor.ts'
import { nameOf } from '../core/audit-names.ts'
import type { AppContext } from '../core/context.ts'
import { conflict, notFound } from '../core/errors.ts'
import { newId } from '../core/ids.ts'
import type { Db } from '../db/index.ts'
import { lockTree } from '../pages/lock.ts'

const groupColumns = (db: Db) =>
  db
    .selectFrom('groups')
    .select((eb) => [
      'groups.id',
      'groups.name',
      'groups.external_id',
      eb
        .selectFrom('group_members')
        .select(eb.fn.countAll<number>().as('n'))
        .whereRef('group_members.group_id', '=', 'groups.id')
        .as('member_count'),
    ])

export async function listGroups(db: Db): Promise<Group[]> {
  const rows = await groupColumns(db).orderBy('groups.name').execute()
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    externalId: row.external_id,
    memberCount: Number(row.member_count ?? 0),
  }))
}

export async function getGroup(db: Db, groupId: string): Promise<Group> {
  const row = await groupColumns(db).where('groups.id', '=', groupId).executeTakeFirst()
  if (!row) throw notFound('Group')
  return { id: row.id, name: row.name, externalId: row.external_id, memberCount: Number(row.member_count ?? 0) }
}

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'

/** Turns a duplicate name or claim value into a message for the caller. */
async function unique<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (isUniqueViolation(error)) throw conflict('Another group already has this name or group claim value.')
    throw error
  }
}

export async function createGroup(
  ctx: AppContext,
  actor: Actor,
  input: { name: string; externalId?: string | null | undefined },
): Promise<Group> {
  const id = newId()
  await unique(() =>
    ctx.transaction(actor, async (tx) => {
      await tx.db
        .insertInto('groups')
        .values({ id, name: input.name, external_id: input.externalId || null })
        .execute()
      await tx.audit('group.created', { kind: 'group', id }, { name: input.name, externalId: input.externalId ?? null })
    }),
  )
  return getGroup(ctx.db, id)
}

export async function updateGroup(
  ctx: AppContext,
  actor: Actor,
  groupId: string,
  input: { name?: string | undefined; externalId?: string | null | undefined },
): Promise<Group> {
  await unique(() =>
    ctx.transaction(actor, async (tx) => {
      const group = await tx.db
        .selectFrom('groups')
        .selectAll()
        .where('id', '=', groupId)
        .forUpdate()
        .executeTakeFirst()
      if (!group) throw notFound('Group')
      const set: { name?: string; external_id?: string | null } = {}
      if (input.name !== undefined) set.name = input.name
      if (input.externalId !== undefined) set.external_id = input.externalId || null
      if (Object.keys(set).length === 0) return
      await tx.db.updateTable('groups').set(set).where('id', '=', groupId).execute()
      await tx.audit(
        'group.updated',
        { kind: 'group', id: groupId },
        { ...input, ...(set.name !== undefined && set.name !== group.name ? { oldName: group.name } : {}) },
      )
    }),
  )
  return getGroup(ctx.db, groupId)
}

interface Orphan {
  kind: 'space' | 'page'
  id: string
  spaceName: string
}

/** Spaces and pages where this group holds the only full access. Without it nobody could manage them any more. */
async function onlyFullAccess(db: Db, groupId: string): Promise<Orphan[]> {
  const { rows } = await sql<{ target_id: string; kind: 'space' | 'page'; space_name: string }>`
    select g.target_id, case when s.id is not null then 'space' else 'page' end as kind,
      coalesce(s.name, ps.name, '') as space_name
    from grants g
    left join spaces s on s.id = g.target_id
    left join pages p on p.id = g.target_id
    left join spaces ps on ps.id = p.space_id
    where g.subject_kind = 'group' and g.subject_id = ${groupId}::uuid and g.role = 'full'
      and not exists (
        select 1 from grants o where o.target_id = g.target_id and o.role = 'full'
          and not (o.subject_kind = 'group' and o.subject_id = ${groupId}::uuid))
    order by space_name, g.target_id`.execute(db)
  return rows.map((row) => ({ kind: row.kind, id: row.target_id, spaceName: row.space_name }))
}

/**
 * Deletes a group and its grants. Refused while the group is the only one with full access somewhere, because the
 * place would then have nobody who may manage it. Page titles stay out of the message: administrators do not
 * automatically see pages.
 */
export async function deleteGroup(ctx: AppContext, actor: Actor, groupId: string): Promise<void> {
  await ctx.transaction(actor, async (tx) => {
    // Everybody who writes grants holds this lock. So nobody can save one for the group that would stay without it, or
    // make it the only full access while we look.
    await lockTree(tx.db)
    const group = await tx.db.selectFrom('groups').selectAll().where('id', '=', groupId).forUpdate().executeTakeFirst()
    if (!group) throw notFound('Group')
    const orphans = await onlyFullAccess(tx.db, groupId)
    if (orphans.length > 0) {
      const spaces = orphans.filter((o) => o.kind === 'space').length
      const pages = orphans.length - spaces
      const parts = [
        spaces ? `${spaces} ${spaces === 1 ? 'space' : 'spaces'}` : '',
        pages ? `${pages} ${pages === 1 ? 'page' : 'pages'}` : '',
      ].filter(Boolean)
      throw conflict(
        `This group is the only one with full access to ${parts.join(' and ')}. Give somebody else full access there first.`,
        { targets: orphans },
      )
    }
    const targets = await tx.db
      .deleteFrom('grants')
      .where('subject_kind', '=', 'group')
      .where('subject_id', '=', groupId)
      .returning('target_id')
      .execute()
    const members = await tx.db.selectFrom('group_members').select('user_id').where('group_id', '=', groupId).execute()
    await tx.db.deleteFrom('groups').where('id', '=', groupId).execute()
    await tx.audit('group.deleted', { kind: 'group', id: groupId }, { name: group.name, grants: targets.length })
    await tx.emit('access.changed', {
      targetIds: [groupId, ...new Set(targets.map((t) => t.target_id))],
      userIds: members.map((m) => m.user_id),
    })
  })
}

export async function listMembers(db: Db, groupId: string): Promise<GroupMember[]> {
  const group = await db.selectFrom('groups').select('id').where('id', '=', groupId).executeTakeFirst()
  if (!group) throw notFound('Group')
  const rows = await db
    .selectFrom('group_members')
    .innerJoin('users', 'users.id', 'group_members.user_id')
    .select(['users.id', 'users.name', 'users.kind', 'users.avatar_url', 'group_members.source'])
    .where('group_members.group_id', '=', groupId)
    .orderBy('users.name')
    .execute()
  return rows.map((row) => ({
    user: { id: row.id, name: row.name, kind: row.kind, avatarUrl: row.avatar_url },
    source: row.source,
  }))
}

/** Adds a member by hand. A membership from the provider becomes manual, so that the next sign-in keeps it. */
export async function addMember(ctx: AppContext, actor: Actor, groupId: string, userId: string): Promise<void> {
  await ctx.transaction(actor, async (tx) => {
    // The lock waits for somebody who is deleting the group; then there is none.
    const group = await tx.db
      .selectFrom('groups')
      .select('id')
      .where('id', '=', groupId)
      .forKeyShare()
      .executeTakeFirst()
    if (!group) throw notFound('Group')
    const user = await tx.db.selectFrom('users').select(['id', 'name']).where('id', '=', userId).executeTakeFirst()
    if (!user) throw notFound('User')
    const before = await tx.db
      .selectFrom('group_members')
      .select('source')
      .where('group_id', '=', groupId)
      .where('user_id', '=', userId)
      .executeTakeFirst()
    if (before?.source === 'manual') return
    await tx.db
      .insertInto('group_members')
      .values({ group_id: groupId, user_id: userId, source: 'manual' })
      .onConflict((oc) => oc.columns(['group_id', 'user_id']).doUpdateSet({ source: 'manual' }))
      .execute()
    await tx.audit('group.member_added', { kind: 'group', id: groupId }, { userId, userName: user.name })
    if (!before) await tx.emit('access.changed', { targetIds: [groupId], userIds: [userId] })
  })
}

export async function removeMember(ctx: AppContext, actor: Actor, groupId: string, userId: string): Promise<void> {
  await ctx.transaction(actor, async (tx) => {
    const removed = await tx.db
      .deleteFrom('group_members')
      .where('group_id', '=', groupId)
      .where('user_id', '=', userId)
      .returning('source')
      .executeTakeFirst()
    if (!removed) throw notFound('Member')
    await tx.audit(
      'group.member_removed',
      { kind: 'group', id: groupId },
      { userId, userName: await nameOf(tx.db, 'user', userId), source: removed.source },
    )
    await tx.emit('access.changed', { targetIds: [groupId], userIds: [userId] })
  })
}
