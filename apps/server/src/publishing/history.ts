import { sql } from 'kysely'
import type { AppContext } from '../core/context.ts'

/** Days that a finished run stays in the list of its site, and the number of runs that stay in any case. */
const RUN_DAYS = 90
const RUNS_KEPT = 20

/**
 * Daily: removes the records of old publishing runs. A site that changes often has thousands of them, and only the
 * latest decide anything: whether the site is up to date and how long to wait after failures.
 */
export async function removeOldRuns(ctx: AppContext): Promise<void> {
  await sql`
    delete from publish_runs r where r.finished_at < now() - make_interval(days => ${RUN_DAYS})
      and r.id not in (
        select latest.id from publish_sites s cross join lateral (
          select id from publish_runs where site_id = s.id order by created_at desc limit ${RUNS_KEPT}
        ) latest
      )`.execute(ctx.db)
}
