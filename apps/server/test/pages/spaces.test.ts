import type { AccessInfo, Space, TopLevel, TreeNode } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type TreeTest, treeTest } from './helpers.ts'

describe('spaces', () => {
  let t: TreeTest
  let admin: TestUser
  let member: TestUser
  beforeAll(async () => {
    t = await treeTest()
    admin = await t.app.user('Admin', { admin: true })
    member = await t.app.user('Member')
  })
  afterAll(() => t.close())

  it('lets administrators create spaces; the creator gets full access', async () => {
    expect((await member.request('POST', '/spaces', { name: 'Nope' })).status).toBe(403)
    const space = await admin.ok<Space>('POST', '/spaces', {
      name: 'Docs',
      language: 'english',
      grants: [{ subject: { kind: 'user', id: member.id }, role: 'view' }],
    })
    expect(space).toMatchObject({ name: 'Docs', language: 'english', role: 'full' })
    const info = await admin.ok<AccessInfo>('GET', `/spaces/${space.id}/grants`)
    expect(info.grants.map((g) => [g.name, g.role])).toEqual([
      ['Admin', 'full'],
      ['Member', 'view'],
    ])
    const seen = await member.ok<Space[]>('GET', '/spaces')
    expect(seen.find((s) => s.id === space.id)?.role).toBe('view')
    expect((await admin.request('POST', '/spaces', { name: 'X', language: 'klingon' })).status).toBe(400)
  })

  it('records creating and changing a space in the audit log, with the names at the time', async () => {
    const space = await admin.ok<Space>('POST', '/spaces', {
      name: 'Audited space',
      grants: [{ subject: { kind: 'user', id: member.id }, role: 'view' }],
    })
    // The same values again change nothing, and are not recorded.
    await admin.ok('PATCH', `/spaces/${space.id}`, { name: 'Audited space' })
    await admin.ok('PATCH', `/spaces/${space.id}`, { description: 'About it' })
    await admin.ok('PATCH', `/spaces/${space.id}`, { name: 'Audited space, renamed', description: 'About it' })
    const audit = await t.app.ctx.db
      .selectFrom('audit_log')
      .select(['action', 'data'])
      .where('target_id', '=', space.id)
      .orderBy('id')
      .execute()
    expect(audit).toEqual([
      { action: 'space.created', data: { name: 'Audited space' } },
      {
        action: 'space.access_changed',
        data: {
          grants: [
            { subject: { kind: 'user', id: admin.id }, role: 'full', name: 'Admin' },
            { subject: { kind: 'user', id: member.id }, role: 'view', name: 'Member' },
          ],
          name: 'Audited space',
        },
      },
      { action: 'space.updated', data: { fields: ['description'], name: 'Audited space' } },
      {
        action: 'space.updated',
        data: { fields: ['name'], name: 'Audited space, renamed', oldName: 'Audited space' },
      },
    ])
  })

  it('names the users and groups of grants in the audit log, and keeps everyone without a name', async () => {
    const group = await t.app.group('Readers of the audit')
    // A space of its own: everyone sees the page.
    const spaceId = await t.app.space({ [t.owner.id]: 'full' }, 'Grants in the audit')
    const page = await t.page('Granted page', null, { spaceId })
    await t.owner.ok('PUT', `/pages/${page.id}/grants`, {
      grants: [
        { subject: { kind: 'user', id: t.owner.id }, role: 'full' },
        { subject: { kind: 'group', id: group }, role: 'edit' },
        { subject: { kind: 'everyone' }, role: 'view' },
      ],
    })
    const entry = await t.app.ctx.db
      .selectFrom('audit_log')
      .select('data')
      .where('action', '=', 'page.access_changed')
      .where('target_id', '=', page.id)
      .executeTakeFirstOrThrow()
    expect(entry.data).toEqual({
      name: 'Granted page',
      grants: [
        { subject: { kind: 'user', id: t.owner.id }, role: 'full', name: 'Owner' },
        { subject: { kind: 'group', id: group }, role: 'edit', name: 'Readers of the audit' },
        { subject: { kind: 'everyone' }, role: 'view' },
      ],
    })
  })

  it('accepts known search languages and refuses unknown ones, when creating and when changing a space', async () => {
    const german = await admin.ok<Space>('POST', '/spaces', { name: 'Handbuch', language: 'german' })
    expect(german.language).toBe('german')
    const unknown = await admin.request('POST', '/spaces', { name: 'X', language: 'klingon' })
    expect(unknown.status).toBe(400)
    expect(unknown.body.error.code).toBe('bad_request')
    const changed = await admin.ok<Space>('PATCH', `/spaces/${german.id}`, { language: 'english' })
    expect(changed.language).toBe('english')
    const wrong = await admin.request('PATCH', `/spaces/${german.id}`, { language: 'klingon' })
    expect(wrong.status).toBe(400)
    expect(wrong.body.error.code).toBe('bad_request')
    expect((await admin.ok<Space[]>('GET', '/spaces')).find((s) => s.id === german.id)?.language).toBe('english')
  })

  it('changes and deletes a space only with full access and the right name', async () => {
    const space = await admin.ok<Space>('POST', '/spaces', {
      name: 'Old name',
      grants: [{ subject: { kind: 'user', id: member.id }, role: 'edit' }],
    })
    expect((await member.request('PATCH', `/spaces/${space.id}`, { name: 'New' })).status).toBe(403)
    const renamed = await admin.ok<Space>('PATCH', `/spaces/${space.id}`, { name: 'New name', icon: '📘' })
    expect(renamed).toMatchObject({ name: 'New name', icon: '📘' })
    const page = await t.page('In space', null, { spaceId: space.id, as: member })
    expect((await admin.request('DELETE', `/spaces/${space.id}?confirm=Old%20name`)).status).toBe(400)
    expect((await member.request('DELETE', `/spaces/${space.id}?confirm=New%20name`)).status).toBe(403)
    await admin.ok('DELETE', `/spaces/${space.id}?confirm=New%20name`)
    expect((await member.ok<Space[]>('GET', '/spaces')).some((s) => s.id === space.id)).toBe(false)
    expect((await member.request('GET', `/pages/${page.id}`)).status).toBe(404)
    expect((await member.request('GET', `/spaces/${space.id}/tree`)).status).toBe(404)
    expect(t.fakes.disconnected).toContain(page.id)
  })

  it('shows a space with role null and hidden parents as top level to somebody who sees a deep page', async () => {
    const top = await t.page('Hidden top')
    const mid = await t.page('Hidden mid', top.id)
    const deep = await t.page('Shared deep', mid.id)
    await t.page('Shared child', deep.id)
    await t.owner.ok('PUT', `/pages/${deep.id}/grants`, {
      grants: [
        { subject: { kind: 'user', id: t.owner.id }, role: 'full' },
        { subject: { kind: 'user', id: member.id }, role: 'comment' },
      ],
    })
    const spaces = await member.ok<Space[]>('GET', '/spaces')
    expect(spaces.find((s) => s.id === t.spaceId)?.role).toBeNull()
    const level = await member.ok<TreeNode[]>('GET', `/spaces/${t.spaceId}/tree`)
    expect(level).toEqual([
      expect.objectContaining({ id: deep.id, parentId: null, hasChildren: true, role: 'comment', restricted: true }),
    ])
    expect(await t.level(member, deep.id)).toEqual(['Shared child'])
    expect(await member.ok('GET', `/pages/${deep.id}/path`)).toEqual([])
    const page = await member.ok('GET', `/pages/${deep.id}`)
    expect(page).toMatchObject({ parentId: null, breadcrumbs: [], role: 'comment' })
    expect((await member.request('GET', `/spaces/${t.spaceId}/tree?parentId=${mid.id}`)).status).toBe(404)
    // The owner sees the real place, and hasChildren of the hidden parent counts only visible children.
    expect((await t.owner.ok('GET', `/pages/${deep.id}`)).breadcrumbs.map((b: { title: string }) => b.title)).toEqual([
      'Hidden top',
      'Hidden mid',
    ])
  })

  it('gives the top level of several spaces at once, and leaves out the hidden ones without a word', async () => {
    const open = await admin.ok<Space>('POST', '/spaces', {
      name: 'Open',
      grants: [{ subject: { kind: 'user', id: member.id }, role: 'view' }],
    })
    const hidden = await admin.ok<Space>('POST', '/spaces', { name: 'Hidden' })
    const empty = await admin.ok<Space>('POST', '/spaces', {
      name: 'Empty',
      grants: [{ subject: { kind: 'user', id: member.id }, role: 'view' }],
    })
    const second = await t.page('Second', null, { spaceId: open.id, as: admin })
    const first = await t.page('First', null, { spaceId: open.id, as: admin })
    await admin.ok('POST', `/pages/${first.id}/move`, { spaceId: open.id, parentId: null, before: second.id })
    await t.page('Below', first.id, { spaceId: open.id, as: admin })
    await t.page('Secret', null, { spaceId: hidden.id, as: admin })

    const unknown = '01a280af-0000-7000-8000-000000000000'
    const load = (user: TestUser, ids: string[]) => user.ok<TopLevel[]>('GET', `/tree?spaceIds=${ids.join(',')}`)
    const ids = [open.id, hidden.id, empty.id, unknown]
    const seen = await load(member, ids)
    expect(new Map(seen.map((s) => [s.spaceId, s.pages.map((p) => p.title)]))).toEqual(
      new Map([
        [open.id, ['First', 'Second']],
        [empty.id, []],
      ]),
    )
    expect(seen.find((s) => s.spaceId === open.id)?.pages).toEqual(
      await member.ok<TreeNode[]>('GET', `/spaces/${open.id}/tree`),
    )
    expect((await load(admin, ids)).map((s) => s.spaceId).sort()).toEqual([open.id, hidden.id, empty.id].sort())
    // Somebody without any access learns nothing, not even which of the ids exist.
    const stranger = await t.app.user('Stranger')
    expect(await load(stranger, ids)).toEqual([])
  })

  it('refuses a list of spaces that is empty, broken or too long', async () => {
    const id = (n: number) => `01a280af-0000-7000-8000-${String(n).padStart(12, '0')}`
    for (const value of ['', ',', 'x', `${id(1)},x`, Array.from({ length: 101 }, (_, n) => id(n)).join(',')])
      expect((await member.request('GET', `/tree?spaceIds=${value}`)).status, value.slice(0, 50)).toBe(400)
    expect((await member.request('GET', '/tree')).status).toBe(400)
  })

  it('lets an administrator grant themselves access, with an audit entry', async () => {
    const page = await t.page('Admin target')
    expect((await admin.request('GET', `/pages/${page.id}`)).status).toBe(404)
    await admin.ok('PUT', `/spaces/${t.spaceId}/grants`, {
      grants: [
        { subject: { kind: 'user', id: t.owner.id }, role: 'full' },
        { subject: { kind: 'user', id: admin.id }, role: 'view' },
      ],
    })
    expect((await admin.request('GET', `/pages/${page.id}`)).status).toBe(200)
    const audit = await t.app.ctx.db
      .selectFrom('audit_log')
      .select('action')
      .where('actor_id', '=', admin.id)
      .where('target_id', '=', t.spaceId)
      .execute()
    expect(audit.map((a) => a.action).sort()).toEqual(['admin.access_override', 'space.access_changed'])
    // A grant list without full access is refused, so that nobody can lock everybody out.
    const none = await t.owner.request('PUT', `/spaces/${t.spaceId}/grants`, {
      grants: [{ subject: { kind: 'everyone' }, role: 'view' }],
    })
    expect(none.status).toBe(400)
  })

  it('refuses permissions that were worked out from an old state, for spaces and pages', async () => {
    const guest = await t.app.user('Guest')
    const grant = (id: string, role: string) => ({ subject: { kind: 'user', id }, role })
    const page = await t.page('Shared')
    for (const path of [`/spaces/${t.spaceId}/grants`, `/pages/${page.id}/grants`]) {
      const read = () => t.owner.ok<AccessInfo>('GET', path)
      await t.owner.ok('PUT', path, { grants: [grant(t.owner.id, 'full'), grant(guest.id, 'view')] })
      const before = await read()
      // Meanwhile somebody takes the guest's access away.
      await t.owner.ok('PUT', path, { grants: [grant(t.owner.id, 'full')] })
      const wanted = { grants: [...before.grants, grant(member.id, 'edit')] }
      const refused = await t.owner.request('PUT', path, { ...wanted, before })
      expect(refused.status).toBe(409)
      expect(refused.body.error).toMatchObject({ code: 'conflict', details: { changedSince: ['grants'] } })
      expect((await read()).grants.map((g) => g.name)).toEqual(['Owner'])
      // From the present state it works, whatever the order of the list. Without `before` nothing is compared.
      const now = await read()
      await t.owner.ok('PUT', path, { grants: [grant(member.id, 'edit'), ...now.grants], before: now })
      const { source, grants } = await read()
      await t.owner.ok('PUT', path, { grants, before: { source, grants: grants.toReversed() } })
      await t.owner.ok('PUT', path, { grants: [grant(t.owner.id, 'full')] })
    }
    // Own permissions that are gone, or inherited ones that the page has replaced, count as changed too.
    const own = await t.owner.ok<AccessInfo>('GET', `/pages/${page.id}/grants`)
    const inherited = await t.owner.ok<AccessInfo>('DELETE', `/pages/${page.id}/grants`)
    expect(inherited.grants).toMatchObject([{ name: 'Owner', role: 'full' }])
    const put = (before: AccessInfo) =>
      t.owner.request('PUT', `/pages/${page.id}/grants`, { grants: own.grants, before }).then((r) => r.status)
    expect(await put(own)).toBe(409)
    expect(await put(inherited)).toBe(200)
    expect(await put(inherited)).toBe(409)
  })

  it('shows an administrator without a grant the grants of a restricted page, but not its title', async () => {
    const top = await t.page('Secret top')
    const child = await t.page('Secret child', top.id)
    await t.owner.ok('PUT', `/pages/${top.id}/grants`, {
      grants: [{ subject: { kind: 'user', id: t.owner.id }, role: 'full' }],
    })
    for (const id of [top.id, child.id]) {
      const info = await admin.ok<AccessInfo>('GET', `/pages/${id}/grants`)
      expect(info.source).toEqual({ kind: id === top.id ? 'self' : 'page', id: top.id, title: null })
      expect(info.grants.map((g) => g.role)).toEqual(['full'])
      expect(JSON.stringify(info)).not.toContain('Secret')
    }
    expect((await t.owner.ok<AccessInfo>('GET', `/pages/${child.id}/grants`)).source.title).toBe('Secret top')
    // Once the administrator grants himself access, the title shows.
    const after = await admin.ok<AccessInfo>('PUT', `/pages/${top.id}/grants`, {
      grants: [
        { subject: { kind: 'user', id: t.owner.id }, role: 'full' },
        { subject: { kind: 'user', id: admin.id }, role: 'view' },
      ],
    })
    expect(after.source.title).toBe('Secret top')
  })
})
