import type { AccessInfo, Grant, GrantWithName, Role } from '@twigpage/schema/api'
import { describe, expect, it } from 'vitest'
import { followAccess, grantChanges, isChanged, removeGrant, sameGrants, shareWarnings, upsertGrant } from './grants.ts'

const me = '00000000-0000-7000-8000-000000000001'
const other = '00000000-0000-7000-8000-000000000002'
const group = '00000000-0000-7000-8000-000000000003'
const mine: Grant = { subject: { kind: 'user', id: me }, role: 'full' }

describe('share warnings', () => {
  it('warns when somebody removes their own full access', () => {
    const after: Grant[] = [{ subject: { kind: 'user', id: other }, role: 'full' }]
    expect(shareWarnings([mine], after, me, false).removesOwnFull).toBe(true)
    expect(shareWarnings([mine], after, me, true).removesOwnFull).toBe(false)
    expect(shareWarnings([mine], [{ ...mine, role: 'edit' }], me, false).removesOwnFull).toBe(true)
  })
  it('counts full access through everyone as own access', () => {
    const everyone: Grant = { subject: { kind: 'everyone' }, role: 'full' }
    expect(shareWarnings([everyone], [everyone], me, false).removesOwnFull).toBe(false)
    expect(shareWarnings([everyone], [everyone], me, false).everyone).toBe(true)
  })
  it('warns when nobody keeps full access', () => {
    expect(shareWarnings([mine], [{ subject: { kind: 'group', id: group }, role: 'edit' }], me, false).noFull).toBe(
      true,
    )
    expect(shareWarnings([mine], [], me, false).noFull).toBe(false)
  })
})

describe('grant lists', () => {
  it('replaces the role of an existing subject instead of adding it twice', () => {
    const list = upsertGrant([{ ...mine, name: 'Me' }], { ...mine, role: 'view', name: 'Me' })
    expect(list).toEqual([{ subject: { kind: 'user', id: me }, role: 'view', name: 'Me' }])
    expect(removeGrant(list, mine.subject)).toEqual([])
  })
  it('compares grants regardless of order', () => {
    const a: Grant[] = [mine, { subject: { kind: 'everyone' }, role: 'view' }]
    expect(sameGrants(a, [...a].reverse())).toBe(true)
    expect(sameGrants(a, [mine])).toBe(false)
  })
})

describe('a draft while others change the permissions', () => {
  const page = '00000000-0000-7000-8000-0000000000aa'
  const space = '00000000-0000-7000-8000-0000000000bb'
  const named = (id: string, role: Role): GrantWithName => ({ subject: { kind: 'user', id }, role, name: id })
  const access = (source: string, ...grants: GrantWithName[]): AccessInfo => ({
    source: { kind: source === page ? 'self' : 'space', id: source, title: null },
    grants,
  })

  it('follows the server as long as nothing was changed', () => {
    const first = followAccess(null, access(page, named(me, 'full')), page)!
    expect(first).toMatchObject({ grants: [named(me, 'full')], overtaken: false })
    expect(followAccess(first, access(page, named(me, 'full')), page)).toBe(first)
    const second = followAccess(first, access(page, named(me, 'full'), named(other, 'view')), page)
    expect(second).toMatchObject({ grants: [named(me, 'full'), named(other, 'view')], overtaken: false })
    expect(followAccess(first, access(space, named(me, 'full')), page)).toBeNull()
  })

  it('puts own changes on top, but never brings back somebody who was removed', () => {
    const base = access(page, named(me, 'full'), named(other, 'view'), named(group, 'view'))
    const draft = { base, grants: [named(me, 'full'), named(other, 'edit'), named(group, 'edit')], overtaken: false }
    const now = access(page, named(me, 'full'), named(other, 'comment'))
    const next = followAccess(draft, now, page)!
    expect(next).toEqual({
      base: now,
      grants: [named(me, 'full'), named(other, 'edit')],
      overtaken: true,
      dropped: [named(group, 'edit')],
    })
    const changes = grantChanges(now.grants, next.grants)
    expect([...changes.changed]).toEqual([`user:${other}`])
    expect(changes.removed).toEqual([])
    expect(grantChanges(now.grants, [named(me, 'full')]).removed).toEqual([named(other, 'comment')])
  })

  it('names the changes that were dropped, until the person has closed the dialog', () => {
    const base = access(page, named(me, 'full'), named(other, 'view'), named(group, 'view'))
    const draft = { base, grants: [named(me, 'full'), named(other, 'edit'), named(group, 'view')], overtaken: false }
    const removed = access(page, named(me, 'full'))
    const next = followAccess(draft, removed, page)!
    // Nobody has changed the role of the group here: nothing to say about it.
    expect(next).toEqual({ base: removed, grants: removed.grants, overtaken: true, dropped: [named(other, 'edit')] })
    expect(isChanged(next, page)).toBe(false)
    const later = access(page, named(me, 'full'), named(group, 'comment'))
    expect(followAccess(next, later, page)).toMatchObject({ grants: later.grants, dropped: [named(other, 'edit')] })
    const back = access(page, named(me, 'full'), named(other, 'comment'))
    expect(followAccess(next, back, page)).toEqual({ base: back, grants: back.grants, overtaken: false })
  })

  it('keeps the wish for own permissions when the inherited ones change', () => {
    const draft = { base: access(space, named(me, 'full')), grants: [named(me, 'full')], overtaken: false }
    const now = access(space, named(me, 'full'), named(other, 'view'))
    expect(followAccess(draft, now, page)).toEqual({ base: now, grants: now.grants, overtaken: true })
    const saved = access(page, named(me, 'full'))
    expect(followAccess(draft, saved, page)).toMatchObject({ base: saved, overtaken: false })
  })
})
