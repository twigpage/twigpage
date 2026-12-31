import { sql } from 'kysely'
import type { Db } from '../db/index.ts'

/**
 * Only one structural change of the tree at a time, so that two moves cannot form a loop together.
 *
 * Every transaction that takes several locks takes them in this order, otherwise two of them can wait for each other:
 *
 * 1. the tree, with this function, also before a change that only may move, delete or create pages at its end, and
 *    before every change of `grants`;
 * 2. rows in `databases`, ordered by id and all at once: `lockSchemas` and `holdSchema` in `src/databases`;
 * 3. relations (`lockRelation` in `src/databases`), ordered by their key;
 * 4. rows in `pages`, ordered by id;
 * 5. everything else.
 *
 * Creating rows takes the number of a row from its database after 4. That is allowed because it holds the tree, and so
 * does everything that locks more than one database against it.
 */
export const lockTree = async (trx: Db): Promise<void> => {
  await sql`select pg_advisory_xact_lock(7318240002)`.execute(trx)
}
