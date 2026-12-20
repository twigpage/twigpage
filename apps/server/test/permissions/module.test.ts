import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Actor } from '../../src/core/actor.ts'
import { pageAccess, roleOnTarget, rolesOnTargets, usersWithAccess, visible } from '../../src/permissions/index.ts'
import type { TestUser } from '../harness.ts'
import { type TreeTest, treeTest } from '../pages/helpers.ts'

/** Checks of the permission module itself that the HTTP table cannot reach, because a request loads a fresh actor. */
describe('permission module', () => {
  let t: TreeTest
  let member: TestUser
  let groupId: string
  let pageId: string
  beforeAll(async () => {
    t = await treeTest({ real: true })
    groupId = await t.app.group('Readers')
    member = await t.app.user('Member', { groups: [groupId] })
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'group', subject_id: groupId, role: 'edit' })
      .execute()
    pageId = (await t.page('Shared')).id
  })
  afterAll(() => t.close())

  const sees = async (actor: Actor) => {
    const { rows } = await sql<{
      id: string
    }>`select id from pages where id = ${pageId}::uuid and ${visible(actor)}`.execute(t.app.ctx.db)
    return rows.length === 1
  }

  it('reads group membership from the database, not from a stale actor', async () => {
    const actor = member.actor
    expect(await sees(actor)).toBe(true)
    await t.app.ctx.db.deleteFrom('group_members').where('user_id', '=', member.id).execute()
    expect(await sees(actor)).toBe(false)
    expect(await pageAccess(t.app.ctx.db, actor, pageId)).toBeNull()
    expect(await roleOnTarget(t.app.ctx.db, actor, t.spaceId)).toBeNull()
    await t.app.ctx.db
      .insertInto('group_members')
      .values({ group_id: groupId, user_id: member.id, source: 'manual' })
      .execute()
    // An actor whose list names a group it no longer belongs to gains nothing either.
    const forged: Actor = { ...actor, groupIds: [groupId, t.spaceId] }
    expect((await rolesOnTargets(t.app.ctx.db, forged, [t.spaceId])).get(t.spaceId)).toBe('edit')
  })

  it('takes everything away from a disabled account at once', async () => {
    const actor = member.actor
    await t.app.ctx.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', member.id).execute()
    expect(await sees(actor)).toBe(false)
    expect(await roleOnTarget(t.app.ctx.db, actor, t.spaceId)).toBeNull()
    expect(await usersWithAccess(t.app.ctx.db, t.spaceId, [member.id, t.owner.id])).toEqual(new Set([t.owner.id]))
    await t.app.ctx.db.updateTable('users').set({ disabled_at: null }).where('id', '=', member.id).execute()
    expect(await sees(actor)).toBe(true)
  })

  it('caps a read-only token at view, also in SQL', async () => {
    const actor: Actor = { ...member.actor, scope: 'read', agent: true }
    expect(await roleOnTarget(t.app.ctx.db, actor, t.spaceId)).toBe('view')
    const { rows } = await sql<{ id: string }>`select id from pages
      where id = ${pageId}::uuid and ${visible(actor, 'edit')}`.execute(t.app.ctx.db)
    expect(rows).toEqual([])
  })

  it('gives administrators no access to pages', async () => {
    const admin = await t.app.user('Admin', { admin: true })
    expect(await sees(admin.actor)).toBe(false)
    expect(await pageAccess(t.app.ctx.db, admin.actor, pageId)).toBeNull()
  })

  it('hides pages of a deleted space everywhere', async () => {
    await t.app.ctx.db.updateTable('spaces').set({ deleted_at: new Date() }).where('id', '=', t.spaceId).execute()
    expect(await sees(t.owner.actor)).toBe(false)
    expect(await usersWithAccess(t.app.ctx.db, t.spaceId, [t.owner.id])).toEqual(new Set())
    await t.app.ctx.db.updateTable('spaces').set({ deleted_at: null }).where('id', '=', t.spaceId).execute()
    expect(await sees(t.owner.actor)).toBe(true)
  })
})
