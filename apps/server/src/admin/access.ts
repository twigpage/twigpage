import type { AuditEntry, Grant } from '@twigpage/schema/api'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { badRequest, notFound } from '../core/errors.ts'
import type { Db } from '../db/index.ts'
import { lockTree } from '../pages/lock.ts'
import { setPageGrants, setSpaceGrants } from '../permissions/index.ts'

async function grantsOf(db: Db, targetId: string): Promise<Grant[]> {
  const rows = await db
    .selectFrom('grants')
    .select(['subject_kind', 'subject_id', 'role'])
    .where('target_id', '=', targetId)
    .execute()
  return rows.map((row) => ({
    subject:
      row.subject_kind === 'everyone'
        ? { kind: 'everyone' as const }
        : { kind: row.subject_kind as 'user' | 'group', id: row.subject_id! },
    role: row.role,
  }))
}

const withFullAccessFor = (grants: Grant[], userId: string): Grant[] => [
  ...grants.filter((grant) => !(grant.subject.kind === 'user' && grant.subject.id === userId)),
  { subject: { kind: 'user', id: userId }, role: 'full' },
]

/**
 * An administrator gives themselves full access to a space or page. Everybody else keeps what they had. For a page
 * that inherits, the inherited grants are copied onto it, so that the administrator gets this page and what is below
 * it, not the whole place the grants come from.
 */
export async function grantSelfAccess(ctx: AppContext, actor: Actor, targetId: string): Promise<void> {
  if (!actor.userId) throw badRequest('Only a person can receive access.')
  await ctx.transaction(actor, async (tx) => {
    // Before the grants are read: a change that somebody saves at the same time would be undone. For a page it also
    // keeps access roots from crossing a simultaneous move.
    await lockTree(tx.db)
    const space = await tx.db
      .selectFrom('spaces')
      .select('id')
      .where('id', '=', targetId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (space) {
      await setSpaceGrants(tx, targetId, withFullAccessFor(await grantsOf(tx.db, targetId), actor.userId!))
      await tx.audit('admin.access_granted', { kind: 'space', id: targetId })
      return
    }
    const page = await tx.db
      .selectFrom('pages')
      .select(['id', 'restricted', 'access_root'])
      .where('id', '=', targetId)
      // The pages of a deleted space stay as they are until somebody restores it.
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom('spaces')
            .select('spaces.id')
            .whereRef('spaces.id', '=', 'pages.space_id')
            .where('spaces.deleted_at', 'is', null),
        ),
      )
      .forUpdate()
      .executeTakeFirst()
    if (!page) throw notFound('Space or page')
    const current = await grantsOf(tx.db, page.restricted ? page.id : page.access_root)
    await setPageGrants(tx, page.id, withFullAccessFor(current, actor.userId!))
    await tx.audit(
      'admin.access_granted',
      { kind: 'page', id: targetId },
      { copiedFrom: page.restricted ? null : page.access_root },
    )
  })
}

/** Tables whose names may be shown in the audit log. Page titles are content, so pages are not here. */
const NAMED_TARGETS = {
  user: 'users',
  group: 'groups',
  space: 'spaces',
  webhook: 'webhooks',
  token: 'api_tokens',
  publish_site: 'publish_sites',
} as const

async function targetNames(
  db: Db,
  rows: { target_kind: string | null; target_id: string | null }[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  for (const [kind, table] of Object.entries(NAMED_TARGETS)) {
    const ids = [...new Set(rows.flatMap((row) => (row.target_kind === kind && row.target_id ? [row.target_id] : [])))]
    if (!ids.length) continue
    const found = await db.selectFrom(table).select(['id', 'name']).where('id', 'in', ids).execute()
    for (const row of found) names.set(row.id, row.name)
  }
  return names
}

/** Audit entries, newest first. Ids are time-ordered (UUID v7), so the id alone is a stable cursor. */
export async function listAudit(
  db: Db,
  query: {
    cursor?: string | undefined
    limit: number
    action?: string | undefined
    actorId?: string | undefined
    targetId?: string | undefined
  },
): Promise<{ items: AuditEntry[]; nextCursor: string | null }> {
  let select = db
    .selectFrom('audit_log')
    .leftJoin('users', 'users.id', 'audit_log.actor_id')
    .select([
      'audit_log.id',
      'audit_log.at',
      'audit_log.action',
      'audit_log.target_kind',
      'audit_log.target_id',
      'audit_log.data',
      'audit_log.ip',
      'users.id as user_id',
      'users.name as user_name',
      'users.kind as user_kind',
      'users.avatar_url as user_avatar',
    ])
    .orderBy('audit_log.id', 'desc')
    .limit(query.limit + 1)
  if (query.cursor) {
    if (!/^[0-9a-f-]{36}$/.test(query.cursor)) throw badRequest('The cursor is not valid.')
    select = select.where('audit_log.id', '<', query.cursor)
  }
  if (query.action) select = select.where('audit_log.action', '=', query.action)
  if (query.actorId) select = select.where('audit_log.actor_id', '=', query.actorId)
  if (query.targetId) select = select.where('audit_log.target_id', '=', query.targetId)
  const rows = await select.execute()
  const page = rows.slice(0, query.limit)
  const names = await targetNames(db, page)
  const items = page.map((row) => ({
    id: row.id,
    at: row.at.toISOString(),
    actor:
      row.user_id && row.user_name && row.user_kind
        ? { id: row.user_id, name: row.user_name, kind: row.user_kind, avatarUrl: row.user_avatar }
        : null,
    action: row.action,
    targetKind: row.target_kind,
    targetId: row.target_id,
    // What is gone from its table is still named by the entry that recorded it.
    targetName: names.get(row.target_id ?? '') ?? (typeof row.data.name === 'string' ? row.data.name : null),
    data: row.data,
    ip: row.ip,
  }))
  return { items, nextCursor: rows.length > query.limit ? items.at(-1)!.id : null }
}
