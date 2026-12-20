import { type RawBuilder, sql } from 'kysely'
import type { Actor } from '../core/actor.ts'
import type { Db } from '../db/index.ts'
import { visible } from '../permissions/index.ts'
import type { Storage } from './model.ts'

let counter = 0
/** Unique alias for nested subqueries, so that correlated references never hit an inner name. */
export const alias = (prefix: string): string => `${prefix}${++counter % 1_000_000}`

/**
 * Pages linked from `owner` (an SQL expression with a page id) through a relation, as rows `(id, created_at)` of the
 * linked pages that the actor may see and that are not in the trash. Links to hidden pages exist but never show.
 */
export function linkedPages(
  storage: Storage,
  owner: RawBuilder<unknown>,
  actor: Actor,
  targetDatabaseId: string,
): { from: RawBuilder<unknown>; page: string; at: string } {
  const r = alias('r')
  const t = alias('t')
  const [source, target] = storage.forward ? ['from_page', 'to_page'] : ['to_page', 'from_page']
  return {
    from: sql`relations ${sql.raw(r)} join pages ${sql.raw(t)} on ${sql.ref(`${t}.id`)} = ${sql.ref(`${r}.${target}`)}
      and ${sql.ref(`${r}.database_id`)} = ${storage.databaseId}::uuid and ${sql.ref(`${r}.property_id`)} = ${storage.propertyId}
      and ${sql.ref(`${r}.${source}`)} = ${owner}
      and ${sql.ref(`${t}.deleted_at`)} is null and not ${sql.ref(`${t}.is_template`)}
      and ${sql.ref(`${t}.database_id`)} = ${targetDatabaseId}::uuid
      and ${visible(actor, 'view', `${t}.access_root`)}`,
    page: t,
    at: `${r}.created_at`,
  }
}

/** JSON array of the visible linked page ids, in the order the links were made. */
export function linkedIdsJson(
  storage: Storage,
  owner: RawBuilder<unknown>,
  actor: Actor,
  targetDatabaseId: string,
): RawBuilder<unknown> {
  const l = linkedPages(storage, owner, actor, targetDatabaseId)
  return sql`(select coalesce(jsonb_agg(${sql.ref(`${l.page}.id`)} order by ${sql.ref(l.at)}, ${sql.ref(`${l.page}.id`)}), '[]'::jsonb) from ${l.from})`
}

/** All stored links of some pages, hidden ones included: owner → linked ids in link order. */
export async function storedLinks(db: Db, storage: Storage, owners: readonly string[]): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>(owners.map((id) => [id, []]))
  if (owners.length === 0) return result
  const [source, target] = storage.forward ? ['from_page', 'to_page'] : ['to_page', 'from_page']
  const { rows } = await sql<{ owner: string; linked: string }>`
    select ${sql.ref(source)} as owner, ${sql.ref(target)} as linked from relations
    where database_id = ${storage.databaseId}::uuid and property_id = ${storage.propertyId}
      and ${sql.ref(source)} = any(${owners as string[]}::uuid[])
    order by created_at, ${sql.ref(target)}`.execute(db)
  for (const row of rows) result.get(row.owner)?.push(row.linked)
  return result
}

/** Of these pages, the ones the actor may see that are not in the trash. */
export async function visiblePageIds(db: Db, actor: Actor, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { rows } = await sql<{ id: string }>`
    select id from pages where id = any(${[...new Set(ids)]}::uuid[]) and deleted_at is null
      and ${visible(actor, 'view', 'pages.access_root')}`.execute(db)
  return new Set(rows.map((row) => row.id))
}
