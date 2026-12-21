import { sql } from 'kysely'
import type { Logger } from 'pino'
import type { Db } from '../db/index.ts'
import type { Actor } from './actor.ts'
import { nameOf } from './audit-names.ts'
import { type DomainEvent, type DomainEvents, type EventBus, type EventType, TRANSIENT } from './events.ts'
import { chunks } from './lists.ts'

export interface Tx {
  /** Use only this inside the transaction, never `ctx.db`. */
  readonly db: Db
  readonly actor: Actor
  /** Stores the event now and tells listeners after the commit. */
  emit<T extends EventType>(type: T, data: DomainEvents[T]): Promise<void>
  /** Like `emit` for many events of one type, in the order of the list. */
  emitMany<T extends EventType>(type: T, list: readonly DomainEvents[T][]): Promise<void>
  /** Runs after a successful commit. An error is only logged, because the change is made. */
  afterCommit(fn: () => void): void
  /**
   * Writes to the audit log. Without a `name` in `data`, the target's current name is stored with the entry, so that it
   * still says what it was about when the target is renamed or gone. After a deletion, pass the name yourself.
   */
  audit(action: string, target: { kind: string; id: string } | null, data?: Record<string, unknown>): Promise<void>
}

/**
 * Runs `fn` in a transaction. If PostgreSQL ends it because of a deadlock, `fn` runs again in a new one, so `fn` must not
 * change anything outside the transaction, except through `afterCommit`. What has to be undone when the transaction
 * fails, such as stored files, belongs around the call of this function.
 */
export type RunTransaction = <T>(actor: Actor, fn: (tx: Tx) => Promise<T>) => Promise<T>

/** How often a transaction is tried when others end it. */
const ATTEMPTS = 4

/** Deadlock and serialization failure: nothing is wrong with the change itself, it only came at the wrong moment. */
const endedByOthers = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code
  return code === '40P01' || code === '40001'
}

/**
 * Connections kept free of `ctx.transaction`. Code inside a transaction also reads through other services, which take a
 * second connection (the documents of a page that is being copied). If waiting transactions held all connections, the
 * one they wait for could never finish and the whole server would stand still. Six are in use by others at most: the
 * reader of stored events, two publishing runs with two each, and one that always comes back.
 */
export const CONNECTIONS_KEPT_FREE = 6

/** Lets at most `size` callers in at a time, in the order in which they came. */
function gate(size: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let free = size
  const queue: (() => void)[] = []
  return async (fn) => {
    if (free > 0) free -= 1
    else await new Promise<void>((resolve) => queue.push(resolve))
    try {
      return await fn()
    } finally {
      const next = queue.shift()
      if (next) next()
      else free += 1
    }
  }
}

/** Writes events with one statement and returns their numbers, which follow the order of the list. */
async function storeEvents(
  trx: Db,
  actor: Actor,
  type: EventType,
  list: readonly object[],
  at: Date,
): Promise<number[]> {
  const ids = list as readonly { pageId?: string; spaceId?: string }[]
  const { rows } = await sql<{ seq: number }>`
    insert into events (type, page_id, space_id, data, actor_id, agent, created_at)
    select ${type}::text, e.page_id, e.space_id, e.data::jsonb, ${actor.userId}::uuid, ${actor.agent}::boolean, ${at}::timestamptz
    from unnest(${ids.map((data) => data.pageId ?? null)}::uuid[], ${ids.map((data) => data.spaceId ?? null)}::uuid[],
      ${list.map((data) => JSON.stringify(data))}::text[]) with ordinality as e(page_id, space_id, data, place)
    order by e.place returning seq`.execute(trx)
  return rows.map((row) => row.seq).sort((a, b) => a - b)
}

export function transactionRunner(
  db: Db,
  bus: EventBus,
  log: Logger,
  newId: () => string,
  poolSize: number,
): RunTransaction {
  const enter = gate(Math.max(1, poolSize - Math.max(CONNECTIONS_KEPT_FREE, Math.ceil(poolSize / 4))))

  async function attempt<T>(actor: Actor, fn: (tx: Tx) => Promise<T>) {
    const events: DomainEvent[] = []
    const callbacks: (() => void)[] = []
    const run = (trx: Db) => {
      const emitMany: Tx['emitMany'] = async (type, list) => {
        for (const part of chunks(list)) {
          const at = new Date()
          const numbers = TRANSIENT.has(type) ? [] : await storeEvents(trx, actor, type, part, at)
          part.forEach((data, i) => {
            events.push({ type, data, actor, at, seq: numbers[i] ?? null } as DomainEvent)
          })
        }
      }
      return fn({
        db: trx,
        actor,
        emit: (type, data) => emitMany(type, [data]),
        emitMany,
        afterCommit(callback) {
          callbacks.push(callback)
        },
        async audit(action, target, data = {}) {
          const name = target && data.name === undefined ? await nameOf(trx, target.kind, target.id) : null
          await trx
            .insertInto('audit_log')
            .values({
              id: newId(),
              actor_id: actor.userId,
              agent: actor.agent,
              action,
              target_kind: target?.kind ?? null,
              target_id: target?.id ?? null,
              data: JSON.stringify(name === null ? data : { ...data, name }),
              ip: actor.ip ?? null,
            })
            .execute()
        },
      })
    }
    return { result: await db.transaction().execute(run), events, callbacks }
  }

  async function repeated<T>(actor: Actor, fn: (tx: Tx) => Promise<T>) {
    for (let tried = 1; ; tried++) {
      try {
        return await attempt(actor, fn)
      } catch (error) {
        if (tried >= ATTEMPTS || !endedByOthers(error)) throw error
      }
    }
  }

  return async (actor, fn) => {
    const { result, events, callbacks } = await enter(() => repeated(actor, fn))
    for (const callback of callbacks) {
      try {
        callback()
      } catch (error) {
        log.error({ err: error }, 'A step after a transaction failed')
      }
    }
    for (const event of events) bus.publish(event)
    return result
  }
}
