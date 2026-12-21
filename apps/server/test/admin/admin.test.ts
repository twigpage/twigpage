import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { newId } from '../../src/core/ids.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

describe('administration', () => {
  let app: TestApp
  let admin: TestUser
  let person: TestUser

  beforeAll(async () => {
    app = await createTestApp()
    admin = await app.user('Avery Admin', { admin: true })
    person = await app.user('Pat Person')
  })
  afterAll(() => app?.close())

  it('is only for administrators, and not through read-only tokens', async () => {
    expect((await person.request('GET', '/admin/users')).status).toBe(403)
    const token = await admin.token('read')
    const reply = await app.http.inject({
      method: 'GET',
      url: '/api/v1/admin/users',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(reply.statusCode).toBe(403)
    expect((await admin.request('GET', '/admin/users')).status).toBe(200)
  })

  it('lists people with their groups, and finds them by name or email', async () => {
    const group = await app.group('Listing')
    await admin.ok('PUT', `/admin/groups/${group}/members/${person.id}`)
    const all = await admin.ok('GET', '/admin/users')
    const pat = all.find((u: { id: string }) => u.id === person.id)
    expect(pat).toMatchObject({
      name: 'Pat Person',
      email: 'pat.person@example.com',
      disabled: false,
      groupIds: [group],
    })
    expect((await admin.ok('GET', '/admin/users?query=pat.person')).map((u: { id: string }) => u.id)).toEqual([
      person.id,
    ])
  })

  it('never removes the last active administrator', async () => {
    const solo = await createTestApp()
    try {
      const only = await solo.user('Only Admin', { admin: true })
      const other = await solo.user('Other')
      const refused = await only.request('PATCH', `/admin/users/${only.id}`, { isAdmin: false })
      expect(refused.status).toBe(409)
      expect((await only.request('PATCH', `/admin/users/${only.id}`, { disabled: true })).status).toBe(409)
      await only.ok('PATCH', `/admin/users/${other.id}`, { isAdmin: true })
      // Two administrators removing each other at the same time: one of them must stay.
      const second = await solo.user('Second', { admin: true })
      await only.ok('PATCH', `/admin/users/${other.id}`, { isAdmin: false })
      const results = await Promise.all([
        only.request('PATCH', `/admin/users/${second.id}`, { isAdmin: false }),
        second.request('PATCH', `/admin/users/${only.id}`, { isAdmin: false }),
      ])
      // The loser is refused by the check (409) or, if the winner was faster, is no administrator any more (403).
      const statuses = results.map((r) => r.status).sort()
      expect(statuses[0]).toBe(200)
      expect([403, 409]).toContain(statuses[1])
      const left = await solo.ctx.db
        .selectFrom('users')
        .select('id')
        .where('is_admin', '=', true)
        .where('disabled_at', 'is', null)
        .execute()
      expect(left).toHaveLength(1)
    } finally {
      await solo.close()
    }
  })

  it('ends sessions and tokens of a disabled account and tells everybody listening', async () => {
    const target = await app.user('To Disable')
    const token = await target.token('write')
    const seen: (string[] | null)[] = []
    const stop = app.ctx.bus.on('access.changed', (event) => void seen.push(event.data.userIds))
    const updated = await admin.ok('PATCH', `/admin/users/${target.id}`, { disabled: true })
    stop()
    expect(updated.disabled).toBe(true)
    expect((await target.request('GET', '/me')).status).toBe(401)
    const withToken = await app.http.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(withToken.statusCode).toBe(401)
    await app.settle()
    expect(seen).toContainEqual([target.id])
    // Enabling again does not bring back old tokens.
    await admin.ok('PATCH', `/admin/users/${target.id}`, { disabled: false })
    const again = await app.http.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(again.statusCode).toBe(401)
    const audit = await admin.ok('GET', `/admin/audit?targetId=${target.id}`)
    expect(audit.items.map((e: { action: string }) => e.action)).toEqual(['user.enabled', 'user.disabled'])
  })

  it('ends all sessions of a person', async () => {
    const target = await app.user('Many Sessions')
    await admin.ok('DELETE', `/admin/users/${target.id}/sessions`)
    expect((await target.request('GET', '/me')).status).toBe(401)
    expect((await admin.request('DELETE', `/admin/users/${newId()}/sessions`)).status).toBe(404)
  })

  it('creates service accounts with tokens, and manages tokens only for them', async () => {
    const service = await admin.ok('POST', '/admin/service-accounts', { name: 'Docs bot' })
    expect(service).toMatchObject({ kind: 'service', ownerId: admin.id, name: 'Docs bot' })
    const created = await admin.ok('POST', `/admin/users/${service.id}/tokens`, {
      name: 'CI',
      scope: 'read',
      expiresInDays: 30,
    })
    expect(created.token).toMatch(/^twp_/)
    const me = await app.http.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { authorization: `Bearer ${created.token}` },
    })
    expect(me.json().user).toMatchObject({ id: service.id, kind: 'service' })
    expect((await admin.ok('GET', `/admin/users/${service.id}/tokens`)).map((t: { id: string }) => t.id)).toEqual([
      created.id,
    ])
    expect((await admin.request('GET', `/admin/users/${person.id}/tokens`)).status).toBe(404)
    expect(
      (await admin.request('POST', `/admin/users/${person.id}/tokens`, { name: 'x', scope: 'write', expiresInDays: 1 }))
        .status,
    ).toBe(404)
    await admin.ok('DELETE', `/admin/users/${service.id}/tokens/${created.id}`)
    const revoked = await app.http.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { authorization: `Bearer ${created.token}` },
    })
    expect(revoked.statusCode).toBe(401)
    // Service account names may change; names of people come from the provider.
    expect((await admin.ok('PATCH', `/admin/users/${service.id}`, { name: 'Docs agent' })).name).toBe('Docs agent')
    expect((await admin.request('PATCH', `/admin/users/${person.id}`, { name: 'Other' })).status).toBe(400)
  })

  it('creates tokens only within a session, also for service accounts', async () => {
    const service = await admin.ok('POST', '/admin/service-accounts', { name: 'Bot' })
    const token = await admin.token('write')
    const reply = await app.http.inject({
      method: 'POST',
      url: `/api/v1/admin/users/${service.id}/tokens`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'x', scope: 'write', expiresInDays: 1 }),
    })
    expect(reply.statusCode).toBe(403)
  })

  it('manages groups and members', async () => {
    const group = await admin.ok('POST', '/admin/groups', { name: 'Writers', externalId: 'writers' })
    expect(group).toMatchObject({ name: 'Writers', externalId: 'writers', memberCount: 0 })
    expect((await admin.request('POST', '/admin/groups', { name: 'Writers' })).status).toBe(409)
    const seen: (string[] | null)[] = []
    const stop = app.ctx.bus.on('access.changed', (event) => void seen.push(event.data.userIds))
    expect((await admin.ok('PUT', `/admin/groups/${group.id}/members/${person.id}`)).memberCount).toBe(1)
    await app.settle()
    stop()
    expect(seen).toContainEqual([person.id])
    // A membership from the provider becomes manual when an administrator adds the person by hand.
    const other = await app.user('Provider Member')
    await app.ctx.db
      .insertInto('group_members')
      .values({ group_id: group.id, user_id: other.id, source: 'provider' })
      .execute()
    await admin.ok('PUT', `/admin/groups/${group.id}/members/${other.id}`)
    const members = await admin.ok('GET', `/admin/groups/${group.id}/members`)
    expect(members.map((m: { user: { id: string }; source: string }) => [m.user.id, m.source]).sort()).toEqual(
      [
        [person.id, 'manual'],
        [other.id, 'manual'],
      ].sort(),
    )
    expect((await admin.ok('DELETE', `/admin/groups/${group.id}/members/${other.id}`)).memberCount).toBe(1)
    expect((await admin.request('DELETE', `/admin/groups/${group.id}/members/${other.id}`)).status).toBe(404)
    expect((await admin.ok('PATCH', `/admin/groups/${group.id}`, { externalId: null })).externalId).toBeNull()
    expect((await admin.ok('GET', '/admin/groups')).some((g: { id: string }) => g.id === group.id)).toBe(true)
    await admin.ok('DELETE', `/admin/groups/${group.id}`)
    expect((await admin.request('GET', `/admin/groups/${group.id}/members`)).status).toBe(404)
  })

  it('refuses to delete a group that is the only one with full access somewhere', async () => {
    const group = await app.group('Owners')
    const space = await app.space([
      { subject: { kind: 'group', id: group }, role: 'full' },
      { subject: { kind: 'everyone' }, role: 'view' },
    ])
    const refused = await admin.request('DELETE', `/admin/groups/${group}`)
    expect(refused.status).toBe(409)
    expect(refused.body.error.message).toContain('only one with full access to 1 space')
    expect(refused.body.error.details.targets).toEqual([{ kind: 'space', id: space, spaceName: 'Space' }])
    // With somebody else holding full access, the group and its grants go.
    await app.ctx.db
      .insertInto('grants')
      .values({ target_id: space, subject_kind: 'user', subject_id: person.id, role: 'full' })
      .execute()
    await admin.ok('DELETE', `/admin/groups/${group}`)
    const grants = await app.ctx.db.selectFrom('grants').select('subject_id').where('target_id', '=', space).execute()
    expect(grants.map((g) => g.subject_id).sort()).toEqual([null, person.id].sort())
  })

  it('lets an administrator take full access to a space, recorded in the audit log', async () => {
    const space = await app.space({ [person.id]: 'full' }, 'Private')
    await admin.ok('POST', '/admin/access', { targetId: space })
    const grants = await app.ctx.db
      .selectFrom('grants')
      .select(['subject_id', 'role'])
      .where('target_id', '=', space)
      .execute()
    expect(grants.map((g) => `${g.subject_id}:${g.role}`).sort()).toEqual(
      [`${admin.id}:full`, `${person.id}:full`].sort(),
    )
    const audit = await admin.ok('GET', `/admin/audit?action=admin.access_granted&targetId=${space}`)
    expect(audit.items).toHaveLength(1)
    expect(audit.items[0]).toMatchObject({ actor: { id: admin.id }, targetKind: 'space' })
    expect((await person.request('POST', '/admin/access', { targetId: space })).status).toBe(403)
    expect((await admin.request('POST', '/admin/access', { targetId: newId() })).status).toBe(404)
  })

  it('gives access to a single inheriting page by copying its inherited grants', async () => {
    const space = await app.space({ [person.id]: 'edit' })
    const { db } = app.ctx
    const parent = newId()
    const child = newId()
    for (const [id, parentId] of [
      [parent, null],
      [child, parent],
    ] as const)
      await db
        .insertInto('pages')
        .values({ id, space_id: space, parent_id: parentId, position: 'a0', title: 'Page', access_root: space })
        .execute()
    await admin.ok('POST', '/admin/access', { targetId: parent })
    const rows = await db
      .selectFrom('pages')
      .select(['id', 'restricted', 'access_root'])
      .where('space_id', '=', space)
      .execute()
    expect(rows.find((r) => r.id === parent)).toMatchObject({ restricted: true, access_root: parent })
    expect(rows.find((r) => r.id === child)).toMatchObject({ restricted: false, access_root: parent })
    const grants = await db
      .selectFrom('grants')
      .select(['subject_id', 'role'])
      .where('target_id', '=', parent)
      .execute()
    expect(grants.map((g) => `${g.subject_id}:${g.role}`).sort()).toEqual(
      [`${admin.id}:full`, `${person.id}:edit`].sort(),
    )
    // The space itself is unchanged.
    const spaceGrants = await db.selectFrom('grants').select('subject_id').where('target_id', '=', space).execute()
    expect(spaceGrants.map((g) => g.subject_id)).toEqual([person.id])
  })

  it('names the targets in the audit log as they were at the time, also after they are gone', async () => {
    const group = await admin.ok('POST', '/admin/groups', { name: 'Audit names' })
    await admin.ok('PATCH', `/admin/groups/${group.id}`, { name: 'Audit names, changed' })
    const entries = async () =>
      (await admin.ok('GET', `/admin/audit?targetId=${group.id}`)).items.map(
        (e: { action: string; targetName: string | null; data: Record<string, unknown> }) => [
          e.action,
          e.targetName,
          e.data.oldName ?? null,
        ],
      )
    expect(await entries()).toEqual([
      ['group.updated', 'Audit names, changed', 'Audit names'],
      ['group.created', 'Audit names', null],
    ])
    await admin.ok('PATCH', `/admin/groups/${group.id}`, { name: 'Audit names, last' })
    await admin.ok('DELETE', `/admin/groups/${group.id}`)
    expect((await entries()).slice(0, 2)).toEqual([
      ['group.deleted', 'Audit names, last', null],
      ['group.updated', 'Audit names, last', 'Audit names, changed'],
    ])
    // Pages are named by their title.
    const pages = (await admin.ok('GET', '/admin/audit?limit=200')).items.filter(
      (e: { targetKind: string | null }) => e.targetKind === 'page',
    )
    expect(pages.length).toBeGreaterThan(0)
    for (const entry of pages) expect(entry.targetName).toBe('Page')
  })

  it('looks up the current name only for entries that have none stored', async () => {
    const group = await admin.ok('POST', '/admin/groups', { name: 'Old entry' })
    // Entries from before names were stored.
    await app.ctx.db
      .updateTable('audit_log')
      .set({ data: JSON.stringify({ externalId: null }) })
      .where('target_id', '=', group.id)
      .execute()
    await app.ctx.db.updateTable('groups').set({ name: 'Old entry, renamed' }).where('id', '=', group.id).execute()
    const [entry] = (await admin.ok('GET', `/admin/audit?targetId=${group.id}`)).items
    expect(entry.targetName).toBe('Old entry, renamed')
  })

  it('keeps a name the caller passes instead of looking it up', async () => {
    const group = await admin.ok('POST', '/admin/groups', { name: 'Looked up' })
    await app.ctx.transaction(admin.actor, (tx) =>
      tx.audit('group.updated', { kind: 'group', id: group.id }, { name: 'Passed along' }),
    )
    await app.ctx.transaction(admin.actor, (tx) => tx.audit('group.updated', { kind: 'group', id: group.id }))
    const names = (await admin.ok('GET', `/admin/audit?targetId=${group.id}`)).items.map(
      (e: { data: Record<string, unknown> }) => e.data.name,
    )
    expect(names).toEqual(['Looked up', 'Passed along', 'Looked up'])
  })

  it('lists what one request wrote in the order it was written, the newest first', async () => {
    const group = await admin.ok('POST', '/admin/groups', { name: 'In order' })
    // A clock that stands still: all entries are from the same millisecond, as on a fast machine.
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await app.ctx.transaction(admin.actor, async (tx) => {
        for (let step = 1; step <= 20; step++)
          await tx.audit('group.updated', { kind: 'group', id: group.id }, { step })
      })
    } finally {
      vi.useRealTimers()
    }
    const steps = (await admin.ok('GET', `/admin/audit?targetId=${group.id}`)).items.map(
      (e: { data: Record<string, unknown> }) => e.data.step,
    )
    expect(steps).toEqual([...Array.from({ length: 20 }, (_, i) => 20 - i), undefined])
  })

  it('names the members and the owners of tokens', async () => {
    const group = await admin.ok('POST', '/admin/groups', { name: 'Members by name' })
    await admin.ok('PUT', `/admin/groups/${group.id}/members/${person.id}`)
    await admin.ok('DELETE', `/admin/groups/${group.id}/members/${person.id}`)
    const members = (await admin.ok('GET', `/admin/audit?targetId=${group.id}`)).items
    expect(members[0]).toMatchObject({
      action: 'group.member_removed',
      data: { userId: person.id, userName: person.name, source: 'manual', name: 'Members by name' },
    })
    expect(members[1]).toMatchObject({
      action: 'group.member_added',
      data: { userId: person.id, userName: person.name },
    })
    const service = await admin.ok('POST', '/admin/service-accounts', { name: 'Audit robot' })
    const token = await admin.ok('POST', `/admin/users/${service.id}/tokens`, {
      name: 'Audit key',
      scope: 'read',
      expiresInDays: 30,
    })
    await admin.ok('DELETE', `/admin/users/${service.id}/tokens/${token.id}`)
    const tokens = (await admin.ok('GET', `/admin/audit?targetId=${token.id}`)).items
    expect(tokens.map((e: { action: string }) => e.action)).toEqual(['token.revoked', 'token.created'])
    for (const entry of tokens) {
      expect(entry).toMatchObject({ targetName: 'Audit key', data: { userId: service.id, userName: 'Audit robot' } })
      expect(JSON.stringify(entry.data)).not.toContain(token.token)
    }
  })

  it('pages through the audit log with filters', async () => {
    const actorFilter = await admin.ok('GET', `/admin/audit?actorId=${admin.id}&limit=2`)
    expect(actorFilter.items).toHaveLength(2)
    expect(actorFilter.nextCursor).not.toBeNull()
    const next = await admin.ok('GET', `/admin/audit?actorId=${admin.id}&limit=2&cursor=${actorFilter.nextCursor}`)
    const ids = [...actorFilter.items, ...next.items].map((e: { id: string }) => e.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toEqual([...ids].sort().reverse())
    expect((await admin.request('GET', '/admin/audit?cursor=nonsense')).status).toBe(400)
  })
})
