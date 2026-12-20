import type { RepeatHeaders } from '@twigpage/schema/api'
import type { z } from 'zod'
import type { Db } from '../db/index.ts'
import type { Tx } from './transaction.ts'

/** Longer than a browser tab stays offline with something unsent in it. */
const KEPT_DAYS = 7

/**
 * Whether a change was already saved by an earlier request with the same `Idempotency-Key`, whose answer got lost. To be
 * called first in the transaction of the change: the key is stored together with it or not at all, and if the earlier
 * request is still running, this one waits here for its end.
 */
export async function isRepeated(tx: Tx, headers: z.output<typeof RepeatHeaders>): Promise<boolean> {
  const key = headers['idempotency-key']
  if (!key || !tx.actor.userId) return false
  const { numInsertedOrUpdatedRows } = await tx.db
    .insertInto('saved_changes')
    .values({ user_id: tx.actor.userId, key })
    .onConflict((conflict) => conflict.doNothing())
    .executeTakeFirst()
  return !numInsertedOrUpdatedRows
}

export const removeOldKeys = (db: Db) =>
  db
    .deleteFrom('saved_changes')
    .where('saved_at', '<', new Date(Date.now() - KEPT_DAYS * 86_400_000))
    .execute()
