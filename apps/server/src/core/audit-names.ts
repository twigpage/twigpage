import { sql } from 'kysely'
import type { Db } from '../db/index.ts'

/**
 * Where the audit log finds the name of what an entry is about. Pages are named by their title: an entry must still say
 * which page it was about when the page is gone.
 */
export const NAMED_TARGETS = {
  user: { table: 'users', column: 'name' },
  group: { table: 'groups', column: 'name' },
  space: { table: 'spaces', column: 'name' },
  webhook: { table: 'webhooks', column: 'name' },
  token: { table: 'api_tokens', column: 'name' },
  publish_site: { table: 'publish_sites', column: 'name' },
  page: { table: 'pages', column: 'title' },
} as const

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const isNamed = (kind: string): kind is keyof typeof NAMED_TARGETS => Object.hasOwn(NAMED_TARGETS, kind)

/** The current names of the targets, by id. Unknown kinds and rows that are gone are missing from the map. */
export async function currentNames(
  db: Db,
  targets: readonly { kind: string | null; id: string | null }[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  for (const [kind, { table, column }] of Object.entries(NAMED_TARGETS)) {
    const ids = [...new Set(targets.flatMap((t) => (t.kind === kind && t.id && UUID.test(t.id) ? [t.id] : [])))]
    if (!ids.length) continue
    const { rows } = await sql<{ id: string; name: string }>`
      select id, ${sql.ref(column)} as name from ${sql.table(table)} where id = any(${ids}::uuid[])`.execute(db)
    for (const row of rows) names.set(row.id, row.name)
  }
  return names
}

/** The current name of one target, or null. */
export async function nameOf(db: Db, kind: string, id: string): Promise<string | null> {
  if (!isNamed(kind)) return null
  return (await currentNames(db, [{ kind, id }])).get(id) ?? null
}

/** Grants with the names of their users and groups, so that the entry still says who it was when they are gone. */
export async function grantsWithNames<G extends { subject: { kind: string; id?: string } }>(
  db: Db,
  grants: readonly G[],
): Promise<(G & { name?: string })[]> {
  const names = await currentNames(
    db,
    grants.map((grant) => ({ kind: grant.subject.kind, id: grant.subject.id ?? null })),
  )
  return grants.map((grant) => {
    const name = grant.subject.id ? names.get(grant.subject.id) : undefined
    return name === undefined ? grant : { ...grant, name }
  })
}
