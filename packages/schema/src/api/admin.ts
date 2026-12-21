import { z } from 'zod'
import { Id, Role, Timestamp, UserRef } from './common.ts'

export const AdminUser = UserRef.extend({
  email: z.string().nullable(),
  isAdmin: z.boolean(),
  disabled: z.boolean(),
  createdAt: Timestamp,
  lastSeenAt: Timestamp.nullable(),
  /** Administrator responsible for a service account. */
  ownerId: Id.nullable(),
  groupIds: z.array(Id),
})
export type AdminUser = z.infer<typeof AdminUser>
export const UpdateUser = z.object({
  isAdmin: z.boolean().optional(),
  disabled: z.boolean().optional(),
  name: z.string().min(1).max(200).optional(),
})
export const CreateServiceAccount = z.object({ name: z.string().trim().min(1).max(200) })

export const Group = z.object({
  id: Id,
  name: z.string(),
  /** Value of the group claim this group follows. Members are then updated at sign-in. */
  externalId: z.string().nullable(),
  memberCount: z.number().int(),
})
export type Group = z.infer<typeof Group>
export const SaveGroup = z.object({
  name: z.string().trim().min(1).max(200),
  externalId: z.string().max(500).nullable().optional(),
})
export const GroupMember = z.object({ user: UserRef, source: z.enum(['manual', 'provider']) })
export type GroupMember = z.infer<typeof GroupMember>

export const GrantSubject = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('everyone') }),
  z.object({ kind: z.literal('user'), id: Id }),
  z.object({ kind: z.literal('group'), id: Id }),
])
export type GrantSubject = z.infer<typeof GrantSubject>
export const Grant = z.object({ subject: GrantSubject, role: Role })
export type Grant = z.infer<typeof Grant>
export const GrantWithName = Grant.extend({ name: z.string() })
export type GrantWithName = z.infer<typeof GrantWithName>
export const SaveGrants = z.object({
  /** The complete new list. Whoever is not in it loses access. */
  grants: z.array(Grant).max(500),
  /**
   * The answer of `GET` the change started from. If somebody has changed the access since then, the request is refused
   * with `conflict` and nothing changes. Without it, `grants` replaces whatever is there.
   */
  before: z
    .object({
      source: z.object({ kind: z.enum(['self', 'page', 'space']), id: Id }),
      grants: z.array(Grant).max(1000),
    })
    .optional(),
})
export type SaveGrants = z.infer<typeof SaveGrants>
export const AccessInfo = z.object({
  /** Where the effective grants come from. `self` = this page has its own grants. */
  source: z.object({ kind: z.enum(['self', 'page', 'space']), id: Id, title: z.string().nullable() }),
  grants: z.array(GrantWithName),
})
export type AccessInfo = z.infer<typeof AccessInfo>

export const AuditEntry = z.object({
  id: Id,
  at: Timestamp,
  actor: UserRef.nullable(),
  action: z.string(),
  targetKind: z.string().nullable(),
  targetId: z.string().nullable(),
  /**
   * Name of the user, group, space, webhook, token or site, or title of the page, as it was when the entry was written.
   * Entries from before names were stored show the current name. Null if there is none.
   */
  targetName: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
  /**
   * The address the request came from. Null for what the server did by itself, and for entries from before addresses
   * were recorded.
   */
  ip: z.string().nullable(),
})
export type AuditEntry = z.infer<typeof AuditEntry>

export const AdminUserQuery = z.object({
  query: z.string().trim().max(200).optional(),
  kind: z.enum(['person', 'service']).optional(),
})
export const AuditQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  action: z.string().max(100).optional(),
  /** Who did it. */
  actorId: Id.optional(),
  targetId: z.string().max(100).optional(),
})
/** An administrator gives themselves full access to a page or space. Recorded in the audit log. */
export const AdminAccess = z.object({ targetId: Id })
