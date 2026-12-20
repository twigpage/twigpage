import type { AccessInfo, Grant, GrantSubject, GrantWithName, Role } from '@twigpage/schema/api'
import { lostEntries, rebaseList } from '../lib/rebase.ts'

export const subjectKey = (subject: GrantSubject): string =>
  subject.kind === 'everyone' ? 'everyone' : `${subject.kind}:${subject.id}`

export function upsertGrant(list: GrantWithName[], grant: GrantWithName): GrantWithName[] {
  const key = subjectKey(grant.subject)
  return list.some((g) => subjectKey(g.subject) === key)
    ? list.map((g) => (subjectKey(g.subject) === key ? grant : g))
    : [...list, grant]
}

export const removeGrant = (list: GrantWithName[], subject: GrantSubject): GrantWithName[] =>
  list.filter((g) => subjectKey(g.subject) !== subjectKey(subject))

export interface ShareWarnings {
  /** The person loses the full access they had through a direct grant or "everyone". */
  removesOwnFull: boolean
  everyone: boolean
  noFull: boolean
}

/**
 * Warnings shown before saving. Group membership of the person is not known in the browser, so a full grant through a
 * group does not count as their own: the warning may then appear although they keep access, never the other way round.
 */
export function shareWarnings(before: Grant[], after: Grant[], meId: string, isAdmin: boolean): ShareWarnings {
  const fullForMe = (list: Grant[]) =>
    list.some(
      (g) =>
        g.role === 'full' && (g.subject.kind === 'everyone' || (g.subject.kind === 'user' && g.subject.id === meId)),
    )
  return {
    removesOwnFull: !isAdmin && fullForMe(before) && !fullForMe(after),
    everyone: after.some((g) => g.subject.kind === 'everyone'),
    noFull: after.length > 0 && !after.some((g) => g.role === 'full'),
  }
}

export const sameGrants = (a: Grant[], b: Grant[]): boolean => {
  const norm = (list: Grant[]) =>
    list
      .map((g) => `${subjectKey(g.subject)}=${g.role}`)
      .sort()
      .join(',')
  return norm(a) === norm(b)
}

/** Permissions somebody is changing, and the state on the server they started from. */
export interface GrantDraft {
  base: AccessInfo
  grants: GrantWithName[]
  /** Others have changed the permissions since the person began to change them. */
  overtaken: boolean
  /** Changes of the person that have no place any more: somebody else has removed the subject in the meantime. */
  dropped?: GrantWithName[]
}

/** Whether a draft for `targetId` has changes that are not saved. Own permissions instead of inherited ones are one. */
export const isChanged = ({ base, grants }: Pick<GrantDraft, 'base' | 'grants'>, targetId: string): boolean =>
  base.source.id !== targetId || !sameGrants(base.grants, grants)

/**
 * The draft for the state `info` of the space or page `targetId`. The person's own changes go on top of what others
 * have saved in the meantime. Without changes the draft follows the server; inherited permissions have no draft until
 * the person asks for one.
 */
export function followAccess(draft: GrantDraft | null, info: AccessInfo, targetId: string): GrantDraft | null {
  const fresh = info.source.id === targetId ? { base: info, grants: info.grants, overtaken: false } : null
  if (!draft) return fresh
  const { base } = draft
  if (base.source.id === info.source.id && sameGrants(base.grants, info.grants)) return draft
  const key = (grant: GrantWithName) => subjectKey(grant.subject)
  const grants = rebaseList(base.grants, draft.grants, info.grants, key)
  // What was dropped before stays named, too: the person may not have read it yet.
  const dropped = lostEntries(base.grants, draft.grants, grants, key)
    .reduce(upsertGrant, draft.dropped ?? [])
    .filter((grant) => !grants.some((g) => key(g) === key(grant)))
  const next = { base: info, grants }
  if (dropped.length > 0) return { ...next, overtaken: true, dropped }
  return isChanged(draft, targetId) ? { ...next, overtaken: isChanged(next, targetId) } : fresh
}

/** What a draft would change: subjects that are new or get another role, and the ones that would lose access. */
export function grantChanges(before: GrantWithName[], after: GrantWithName[]) {
  const roles = new Map(before.map((grant) => [subjectKey(grant.subject), grant.role]))
  const left = new Set(after.map((grant) => subjectKey(grant.subject)))
  return {
    changed: new Set(
      after.filter(({ subject, role }) => roles.get(subjectKey(subject)) !== role).map((g) => subjectKey(g.subject)),
    ),
    removed: before.filter((grant) => !left.has(subjectKey(grant.subject))),
  }
}

export const ROLE_ORDER: Role[] = ['view', 'comment', 'edit', 'full']
