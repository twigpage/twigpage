import { sql } from 'kysely'
import type { AppContext } from '../core/context.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'

/**
 * The full-text index of a page is built in the language of its space. When a space gets another language, or pages
 * move to a space with another one, their index is built again by this job: a large space would hold the request too
 * long. Until then search still finds the pages by the old stems, by title and by the word list.
 */
export const LANGUAGE_JOB = 'search.language'

/** A whole space, or a page with everything below it. */
export type LanguageJob = { spaceId: string } | { pageId: string }

const BATCH = 500

/**
 * Enqueues the job in the transaction that changes the language, so that it exists exactly if the change does. Without
 * a key: a job that waits already could run before this transaction ends and would then miss its change.
 */
export async function rebuildLanguage(ctx: AppContext, tx: Tx, job: LanguageJob): Promise<void> {
  await ctx.jobs.enqueue(LANGUAGE_JOB, job, { tx })
}

/**
 * Builds the index of the pages again in the language their space has now, not the one at the time of enqueueing:
 * a page that moved on in between still ends up right. Returns the number of pages.
 */
export async function applyLanguage(db: Db, job: LanguageJob, signal?: AbortSignal): Promise<number> {
  const { rows } =
    'spaceId' in job
      ? await sql<{ id: string }>`
          select d.page_id as id from page_docs d join pages p on p.id = d.page_id
          where p.space_id = ${job.spaceId}::uuid order by d.page_id`.execute(db)
      : await sql<{ id: string }>`
          with recursive tree as (
            select id from pages where id = ${job.pageId}::uuid
            union select c.id from pages c join tree on c.parent_id = tree.id
          ) select d.page_id as id from page_docs d join tree on tree.id = d.page_id order by d.page_id`.execute(db)
  const ids = rows.map((row) => row.id)
  for (let start = 0; start < ids.length; start += BATCH) {
    // A stopped worker gives the job back; it starts over, which is harmless.
    signal?.throwIfAborted()
    const batch = ids.slice(start, start + BATCH)
    await sql`update page_docs d set search_vector = page_search_vector(s.language, d.search_text)
      from pages p join spaces s on s.id = p.space_id
      where p.id = d.page_id and d.page_id = any(${batch}::uuid[])`.execute(db)
  }
  return ids.length
}
