import type { OldPublishTarget, PublishTarget } from '@twigpage/schema/api'
import type { Selectable } from 'kysely'
import { newId } from '../core/ids.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import type { DB } from '../db/types.ts'
import { samePlace } from './targets.ts'

/** The earlier targets where files of a site still lie, as the database keeps them. `removal.ts` empties them. */

export type OldTargetRow = Selectable<DB['publish_old_targets']>

export const oldTargets = (db: Db, siteId: string): Promise<OldTargetRow[]> =>
  db
    .selectFrom('publish_old_targets')
    .selectAll()
    .where('site_id', '=', siteId)
    .orderBy('created_at')
    .orderBy('id')
    .execute()

export const toOldTarget = (row: OldTargetRow): OldPublishTarget => ({
  target: row.target as unknown as PublishTarget,
  since: row.created_at.toISOString(),
  error: row.error,
})

/**
 * Remembers that files lie at the site's present target, before it gets `next`. A site that moves back to an earlier
 * target takes over the files there.
 */
export async function leaveTarget(
  tx: Tx,
  site: Selectable<DB['publish_sites']>,
  next: PublishTarget,
  remove: boolean,
): Promise<void> {
  for (const row of await oldTargets(tx.db, site.id))
    if (samePlace(row.target as unknown as PublishTarget, next))
      await tx.db.deleteFrom('publish_old_targets').where('id', '=', row.id).execute()
  if (!remove || !site.target_used) return
  await tx.db
    .insertInto('publish_old_targets')
    .values({
      id: newId(),
      site_id: site.id,
      target: JSON.stringify(site.config['target']),
      ssh_private_key: site.ssh_private_key,
    })
    .execute()
}

/** Leaves the files at all earlier targets. Returns these targets. */
export async function giveUpOldTargets(tx: Tx, siteId: string): Promise<PublishTarget[]> {
  const rows = await tx.db.deleteFrom('publish_old_targets').where('site_id', '=', siteId).returning('target').execute()
  return rows.map((row) => row.target as unknown as PublishTarget)
}

/** Seconds until something that failed `failures` times in a row is tried again. */
export const pauseAfter = (failures: number): number => Math.min(3600, 60 * 2 ** (failures - 1))

export const due = (row: OldTargetRow, now = Date.now()): boolean =>
  !row.tried_at || now - row.tried_at.getTime() >= pauseAfter(row.attempts) * 1000

/**
 * Sites with earlier targets that should be tried again. The first attempt belongs to a run, which first brings the
 * site to its new target; only a disabled site has no runs.
 */
export async function sitesToCleanUp(db: Db): Promise<string[]> {
  const rows = await db
    .selectFrom('publish_old_targets')
    .innerJoin('publish_sites', 'publish_sites.id', 'publish_old_targets.site_id')
    .selectAll('publish_old_targets')
    .where((eb) => eb.or([eb('attempts', '>', 0), eb('publish_sites.enabled', '=', false)]))
    .execute()
  return [...new Set(rows.filter((row) => due(row)).map((row) => row.site_id))]
}
