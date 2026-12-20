import type { AccessInfo, Grant, GroupMember, Role } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { underWay, waitForLocks } from '../locks.ts'

const person = (user: TestUser, role: Role): Grant => ({ subject: { kind: 'user', id: user.id }, role })
const members = (id: string, role: Role): Grant => ({ subject: { kind: 'group', id }, role })

describe('a group that is deleted while others use it', () => {
  let app: TestApp
  let admin: TestUser
  let pat: TestUser
  beforeAll(async () => {
    app = await createTestApp()
    admin = await app.user('Avery Admin', { admin: true })
    pat = await app.user('Pat Person')
  })
  afterAll(() => app?.close())

  it('leaves no entry without a name in permissions that are saved at the same moment', async () => {
    for (let round = 0; round < 15; round++) {
      const group = await app.group(`Round ${round}`)
      const space = await app.space([person(admin, 'full'), members(group, 'view')], `Space ${round}`)
      const [saved, deleted] = await Promise.all([
        admin.request('PUT', `/spaces/${space}/grants`, { grants: [person(admin, 'full'), members(group, 'edit')] }),
        admin.request('DELETE', `/admin/groups/${group}`),
      ])
      // Whoever comes first: the list can name the group while it is there, and not afterwards.
      expect([200, 400]).toContain(saved.status)
      expect(deleted.status).toBeLessThan(300)
      const now = await admin.ok<AccessInfo>('GET', `/spaces/${space}/grants`)
      expect(now.grants.map((g) => g.name)).toEqual(['Avery Admin'])
      const again = [...now.grants.map(({ subject, role }) => ({ subject, role })), person(pat, 'view')]
      await admin.ok('PUT', `/spaces/${space}/grants`, { grants: again, before: now })
    }
  })

  it('is kept when it gets the only full access in the meantime', async () => {
    const group = await app.group('Only one')
    const space = await app.space([person(admin, 'full')], 'Handed over')
    const commit = await underWay(
      app,
      ['select pg_advisory_xact_lock(7318240002)'],
      ['delete from grants where target_id = $1', [space]],
      [
        "insert into grants (target_id, subject_kind, subject_id, role) values ($1, 'group', $2, 'full')",
        [space, group],
      ],
    )
    const deleted = admin.request('DELETE', `/admin/groups/${group}`)
    await waitForLocks(app)
    await commit()
    expect((await deleted).status).toBe(409)
  })

  it('gets no members any more', async () => {
    const group = await app.group('Short-lived')
    const commit = await underWay(app, ['delete from groups where id = $1', [group]])
    const added = admin.request('PUT', `/admin/groups/${group}/members/${pat.id}`)
    await waitForLocks(app)
    await commit()
    expect((await added).status).toBe(404)
  })

  it('takes along a member who is added at the same moment, and tells them', async () => {
    const group = await app.group('Last minute')
    const told: string[] = []
    app.ctx.bus.on('access.changed', (event) => void told.push(...(event.data.userIds ?? [])))
    const commit = await underWay(app, [
      "insert into group_members (group_id, user_id, source) values ($1, $2, 'manual')",
      [group, pat.id],
    ])
    const deleted = admin.request('DELETE', `/admin/groups/${group}`)
    await waitForLocks(app)
    await commit()
    expect((await deleted).status).toBeLessThan(300)
    await app.ctx.bus.idle()
    expect(told).toContain(pat.id)
    expect((await admin.request<GroupMember[]>('GET', `/admin/groups/${group}/members`)).status).toBe(404)
  })
})
