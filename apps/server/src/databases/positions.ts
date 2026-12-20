import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing'
import { sql } from 'kysely'
import { badRequest } from '../core/errors.ts'
import type { Db } from '../db/index.ts'

/** The order of the properties and views of a database. Callers hold the lock of the database (`lockSchema`). */
type Ordered = 'properties' | 'views'

const inOrder = (db: Db, table: Ordered, databaseId: string) =>
  db
    .selectFrom(table)
    .select(['id', 'position'])
    .where('database_id', '=', databaseId)
    .orderBy(sql`position collate "C"`)
    .orderBy(sql`id`)
    .execute()

/**
 * Key for an item that goes after `after`: null = first, nothing = last. `moving` is the item itself when it has a place
 * already. Where no key fits, because two are equal, all items get new keys in their present order.
 */
export async function positionAfter(
  db: Db,
  table: Ordered,
  databaseId: string,
  after?: string | null,
  moving: string | null = null,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const items = (await inOrder(db, table, databaseId)).filter((item) => item.id !== moving)
    const index = after === undefined ? items.length - 1 : after === null ? -1 : items.findIndex((i) => i.id === after)
    if (after && index === -1) throw badRequest('Unknown place in after.')
    const low = items[index]?.position ?? null
    const high = items[index + 1]?.position ?? null
    try {
      if (low !== null && high !== null && low >= high) throw new Error('Equal or unordered keys')
      return generateKeyBetween(low, high)
    } catch (error) {
      if (attempt > 0) throw error
      await repair(db, table, databaseId)
    }
  }
}

async function repair(db: Db, table: Ordered, databaseId: string): Promise<void> {
  const ids = (await inOrder(db, table, databaseId)).map((item) => item.id)
  await sql`update ${sql.table(table)} t set position = v.position
    from unnest(${ids}::text[], ${generateNKeysBetween(null, null, ids.length)}::text[]) as v(id, position)
    where t.database_id = ${databaseId}::uuid and t.id::text = v.id`.execute(db)
}
