import { type RawBuilder, sql } from 'kysely'
import { badRequest } from './errors.ts'
import { isUuid } from './ids.ts'

/*
 * Cursors for lists that show the newest first, by a time and an id. The time is kept in microseconds, as the database
 * has it. A `Date` only has milliseconds: the next page would begin before the rest of the entries from the same
 * moment and leave them out.
 */

/** Column for `encodeTimeCursor`. */
export const microseconds = (column: string): RawBuilder<string> =>
  sql<string>`(extract(epoch from ${sql.ref(column)}) * 1000000)::bigint::text`

export const encodeTimeCursor = (micros: string, id: string): string =>
  Buffer.from(`${micros}|${id}`).toString('base64url')

/** SQL condition for the entries after the cursor, in a list ordered by both columns descending. */
export function afterTimeCursor(cursor: string, time: string, id: string): RawBuilder<boolean> {
  const [micros, last] = Buffer.from(cursor, 'base64url').toString('utf8').split('|')
  if (!isUuid(last) || !/^\d{1,16}$/.test(micros ?? '')) throw badRequest('Invalid cursor.')
  return sql<boolean>`(${sql.ref(time)}, ${sql.ref(id)})
    < (timestamptz 'epoch' + ${micros}::bigint * interval '1 microsecond', ${last}::uuid)`
}
