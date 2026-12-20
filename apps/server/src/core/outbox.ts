import { setTimeout } from 'node:timers/promises'
import { sql } from 'kysely'
import type { PoolClient } from 'pg'
import type { Db } from '../db/index.ts'
import type { AppContext } from './context.ts'
import type { EventType } from './events.ts'

export interface StoredEvent {
  seq: number
  type: EventType
  page_id: string | null
  space_id: string | null
  data: Record<string, unknown>
  actor_id: string | null
  agent: boolean
  created_at: Date
}

/**
 * SQL condition: the event `e` comes after the cursor `c`. The order is (xid, seq), not seq alone: numbers are given when
 * an event is written, so a transaction that started earlier can hold a higher number and commit first. A cursor that
 * only knew the number would pass over the lower one, which commits a moment later, and never come back to it.
 */
export const afterCursor = sql<boolean>`(e.xid, e.seq) > (c.xid, c.seq)`

/**
 * SQL value: no event below this transaction id can appear any more, because every transaction of this database below it
 * has ended. PostgreSQL's own limit, `pg_snapshot_xmin`, counts the transactions of all databases of the server, so a
 * long one of a neighbour would hold up the events here. A transaction is only left out when the server names another
 * database for it, which never changes; one that has just ended, or that this user may not see, still counts. The
 * list of running transactions does not name the current one, which may still write events, too.
 */
const settledBelow = sql`(select least(
  (select running.xid from pg_snapshot_xip(pg_current_snapshot()) as running(xid)
    where not exists (select 1 from pg_stat_activity a
      where a.backend_xid = running.xid::xid and a.datname <> current_database())
    order by running.xid limit 1),
  pg_snapshot_xmax(pg_current_snapshot()),
  pg_current_xact_id_if_assigned()))`

/**
 * Hands every stored event to `handle` at least once, ordered by number within one call. The cursor moves in the same
 * transaction as the work of `handle`, so use the given connection for everything that must not happen twice.
 * Returns the number of events handled. Only one caller per consumer works at a time; others return 0.
 */
export async function consumeEvents(db: Db, consumer: string, handle: HandleEvents, batch = 200): Promise<number> {
  return db.transaction().execute(async (trx) => {
    // A new consumer starts with the present, not with everything that ever happened.
    await sql`insert into event_cursors (consumer, xid, seq)
      values (${consumer}, ${settledBelow}, 0) on conflict do nothing`.execute(trx)
    const cursors = await sql<{ xid: string; seq: number }>`
      select xid, seq from event_cursors where consumer = ${consumer} for update skip locked`.execute(trx)
    const cursor = cursors.rows[0]
    if (!cursor) return 0
    // With the cursor as values the index leads to the first open event; a join reads all that were ever stored.
    const { rows } = await sql<StoredEvent & { xid: string }>`
      select e.seq, e.xid, e.type, e.page_id, e.space_id, e.data, e.actor_id, e.agent, e.created_at
      from events e
      where (e.xid, e.seq) > (${cursor.xid}::xid8, ${cursor.seq}::bigint) and e.xid < ${settledBelow}
      order by e.xid, e.seq limit ${batch}`.execute(trx)
    const last = rows.at(-1)
    if (!last) return 0
    const place = { xid: last.xid, seq: last.seq }
    await handle(
      rows.map(({ xid: _, ...event }) => event).sort((a, b) => a.seq - b.seq),
      trx,
    )
    await sql`update event_cursors set xid = ${place.xid}::xid8, seq = ${place.seq} where consumer = ${consumer}`.execute(
      trx,
    )
    return rows.length
  })
}

export type HandleEvents = (events: StoredEvent[], trx: Db) => Promise<void>

/** How often an event is tried before it is left out, and the pause after the first attempt. */
const ATTEMPTS = 3
const PAUSE_MS = 200

/** SQLSTATE classes about the server and its load, not the data: connection, conflict, resources, shutdown, system. */
const TEMPORARY = /^(08|40|53|55|57P|58)/
const NETWORK = /^E[A-Z_]+$/

/** Failures that are no fault of the event: trying again later can help. */
function temporary(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && (NETWORK.test(code) || TEMPORARY.test(code))) return true
    if (/connection (terminated|error)|timeout exceeded when trying to connect/i.test(current.message)) return true
  }
  return false
}

/**
 * One event at a time, after a batch failed. The event that keeps failing is logged and passed over, so that the ones
 * after it are handled; then batches can go on.
 */
async function consumeSingly(ctx: AppContext, consumer: string, handle: HandleEvents, limit: number): Promise<number> {
  let failed = { seq: -1, attempts: 0 }
  for (let done = 0; done < limit; done++) {
    for (;;) {
      let event: StoredEvent | undefined
      let passedOver = false
      try {
        const count = await consumeEvents(
          ctx.db,
          consumer,
          async (events, trx) => {
            event = events[0]!
            passedOver = event.seq === failed.seq && failed.attempts >= ATTEMPTS
            if (!passedOver) await handle(events, trx)
          },
          1,
        )
        if (count === 0) return done
        if (passedOver) return done + 1
        break
      } catch (error) {
        if (!event || ctx.stopping.aborted || temporary(error)) throw error
        failed = { seq: event.seq, attempts: event.seq === failed.seq ? failed.attempts + 1 : 1 }
        if (failed.attempts >= ATTEMPTS)
          ctx.log.error(
            { err: error, consumer, event: event.type, seq: event.seq, pageId: event.page_id },
            'Left out an event that cannot be handled',
          )
        else await setTimeout(PAUSE_MS * failed.attempts)
      }
    }
  }
  return limit
}

/** Pauses while events are not ready yet: the first one, the longest one, and all of one call together. */
const FIRST_WAIT_MS = 50
const LONGEST_WAIT_MS = 500
const WAIT_MS = 10_000

/** Whether committed events after the cursor exist, also those that `consumeEvents` does not hand out yet. */
async function unread(db: Db, consumer: string): Promise<boolean> {
  const { rows } = await sql<{ unread: boolean }>`
    select ${afterCursor} as unread
      from (select xid, seq from events order by xid desc, seq desc limit 1) e, event_cursors c
      where c.consumer = ${consumer}`.execute(db)
  return rows[0]?.unread ?? false
}

/**
 * Hands all stored events to `handle`, see `consumeEvents`. An event that fails several times in a row is logged and
 * left out. Failures of the database or during a shutdown are thrown: the next run starts there again.
 *
 * Events wait as long as an older writing transaction runs in this database, such as a large save or an import, or
 * while another instance holds the cursor. Both mostly end within moments, so this looks again for some seconds before
 * it leaves the rest to the next run. Returns the number of events that are done.
 */
export async function consumeAll(
  ctx: AppContext,
  consumer: string,
  handle: HandleEvents,
  batch = 200,
): Promise<number> {
  let total = 0
  let waited = 0
  for (let pause = FIRST_WAIT_MS; ; ) {
    let count: number
    try {
      count = await consumeEvents(ctx.db, consumer, handle, batch)
    } catch (error) {
      if (ctx.stopping.aborted || temporary(error)) throw error
      count = await consumeSingly(ctx, consumer, handle, batch)
    }
    total += count
    if (count > 0) {
      pause = FIRST_WAIT_MS
      continue
    }
    if (waited >= WAIT_MS || ctx.stopping.aborted || !(await unread(ctx.db, consumer))) return total
    // Ends at once when the application stops.
    await setTimeout(pause, undefined, { signal: ctx.stopping }).catch(() => {})
    waited += pause
    pause = Math.min(pause * 2, LONGEST_WAIT_MS)
  }
}

/**
 * A database restored into another PostgreSQL server brings transaction ids that this server has not reached yet. Its
 * own events would then sort before the cursors, and consumers would wait for them forever. Gives all stored events
 * the same old id and puts every cursor before its first open event, so that some events may be handled twice but none
 * is missed. Does nothing on a server that is further than the stored ids. Runs at every start, see `migrate`.
 */
export async function adoptRestoredEvents(client: Pick<PoolClient, 'query'>): Promise<boolean> {
  await client.query('begin')
  try {
    const { rows } = await client.query<{ foreign: boolean }>(`
      select exists (select 1 from events where xid > pg_current_xact_id())
        or exists (select 1 from event_cursors where xid > pg_current_xact_id()) as foreign`)
    if (rows[0]?.foreign) {
      await client.query(`
        update event_cursors c set xid = '1', seq = coalesce(
          (select min(e.seq) - 1 from events e where (e.xid, e.seq) > (c.xid, c.seq)),
          (select max(seq) from events), c.seq)`)
      await client.query(`update events set xid = '1'`)
    }
    await client.query('commit')
    return rows[0]?.foreign ?? false
  } catch (error) {
    await client.query('rollback')
    throw error
  }
}
