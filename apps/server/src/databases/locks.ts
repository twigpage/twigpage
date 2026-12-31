import { sql } from 'kysely'
import { notFound } from '../core/errors.ts'
import { lockTree } from '../core/locks.ts'
import type { Tx } from '../core/transaction.ts'
import { loadSchema, type Schema } from './model.ts'

/** Locks of rows in `databases`. Where they stand in the order of all locks is written down in `core/locks.ts`. */

/**
 * Locks databases against other schema changes and against value changes (which take KEY SHARE, see `holdSchema`).
 * Name all that the transaction needs at once.
 */
export async function lockSchemas(tx: Tx, databaseIds: readonly string[]): Promise<void> {
  const ids = [...new Set(databaseIds.map((id) => id.toLowerCase()))]
  // A transaction that creates rows holds the tree and then takes one database after the other.
  if (ids.length > 1) await lockTree(tx.db)
  const { rows } = await sql`select 1 from databases where page_id = any(${ids}::uuid[])
    order by page_id for update`.execute(tx.db)
  if (rows.length < ids.length) throw notFound('Database')
}

export const lockSchema = (tx: Tx, databaseId: string): Promise<void> => lockSchemas(tx, [databaseId])

/**
 * Keeps the schema as it is until the transaction ends, so that values are always written against the current types. For
 * the relations among `fields` that includes the databases they lead to: whether a page there takes one link or many is
 * a setting of the property on the other side.
 */
export async function holdSchema(tx: Tx, databaseId: string, fields: readonly string[] = []): Promise<Schema> {
  for (;;) {
    const { rows } = await sql<{ page_id: string }>`
      select page_id from databases where page_id in (
        select ${databaseId}::uuid union
        select (config ->> 'databaseId')::uuid from properties
        where database_id = ${databaseId}::uuid and type = 'relation' and id = any(${fields as string[]}::text[])
      ) order by page_id for key share`.execute(tx.db)
    const held = new Set(rows.map((row) => row.page_id))
    const schema = await loadSchema(tx.db, databaseId)
    // A property can have become a relation while this waited. Now that the schema is held, once more is enough.
    const missing = fields.some((field) => {
      const def = schema.all.get(field)?.def
      return def?.type === 'relation' && schema.related.has(def.config.databaseId) && !held.has(def.config.databaseId)
    })
    if (!missing) return schema
  }
}
