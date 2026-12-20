import { z } from 'zod'

export const Id = z.uuid()
export type Id = string
export const Timestamp = z.iso.datetime({ offset: true })

/** Roles from weak to strong. Each role includes the ones before it. */
export const ROLES = ['view', 'comment', 'edit', 'full'] as const
export const Role = z.enum(ROLES)
export type Role = z.infer<typeof Role>
export const roleAtLeast = (role: Role | null | undefined, needed: Role): boolean =>
  role != null && ROLES.indexOf(role) >= ROLES.indexOf(needed)

export const ERROR_CODES = [
  'bad_request',
  'unauthenticated',
  'forbidden',
  'not_found',
  'conflict',
  /** An edit names a block that has changed since it was read. `details` holds the current blocks. */
  'stale_block',
  'too_large',
  'unsupported_type',
  'rate_limited',
  'schema_version',
  'internal',
] as const
export const ErrorCode = z.enum(ERROR_CODES)
export type ErrorCode = z.infer<typeof ErrorCode>
export const ErrorBody = z.object({
  error: z.object({ code: ErrorCode, message: z.string(), details: z.unknown().optional() }),
})
export type ErrorBody = z.infer<typeof ErrorBody>

export const UserRef = z.object({
  id: Id,
  name: z.string(),
  kind: z.enum(['person', 'service']),
  avatarUrl: z.string().nullable(),
})
export type UserRef = z.infer<typeof UserRef>

/** Who made a change. `agent` is true for changes through a token (API or MCP), also for a person's own token. */
export const Author = z.object({ user: UserRef.nullable(), agent: z.boolean() })
export type Author = z.infer<typeof Author>

export const Ok = z.object({ ok: z.literal(true) })
/**
 * `Idempotency-Key` is for clients that send a change again when they get no answer: a new UUID for every change, the
 * same one for every attempt. A change with a known key is not made a second time, so it does not undo what somebody
 * else has written since; the answer shows the current state. Keys belong to the person and are kept for a week.
 */
export const RepeatHeaders = z.looseObject({ 'idempotency-key': Id.optional() })
export const cursorPage = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() })
export const QueryBoolean = z.enum(['true', 'false']).transform((v) => v === 'true')
/** Emoji, or `tp-file:<id>` for an uploaded icon. */
export const Icon = z.string().max(200).nullable()
export const Title = z.string().max(2000)
