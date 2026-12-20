import { type RawBuilder, sql } from 'kysely'
import type { Db } from '../db/index.ts'

/**
 * The word list (`search_words`) holds every word of all texts and titles once, as it is written. The full-text index
 * cannot take its place: in a space with a language it has stems, and `Rechnung` is not part of `reisekostenabrechn`.
 * The list says nothing about pages and is never shown. Search uses it to find the words that contain a part of a word
 * or that a misspelt word means; `expand.ts` says how that stays invisible where they are only on hidden pages.
 */

/** In alphabetical order: simultaneous inserts of the same new words in different orders would end in a deadlock. */
const insertWords = (documents: RawBuilder<boolean>, pages: RawBuilder<boolean>) => sql`insert into search_words (word)
  select word from (
    select w.lexeme from page_docs d, unnest(page_search_vector('simple', d.search_text)) w where ${documents}
    union select w.lexeme from pages p, unnest(to_tsvector('simple', p.title)) w where ${pages}
  ) words(word)
  order by word on conflict do nothing`

/** Adds the words of these pages. Called after changes; words of deleted content stay until the rebuild. */
export async function addWords(db: Db, pageIds: readonly string[]): Promise<void> {
  if (pageIds.length === 0) return
  const ids = sql`${pageIds as string[]}::uuid[]`
  await insertWords(sql`d.page_id = any(${ids})`, sql`p.id = any(${ids})`).execute(db)
}

/** Builds the list again from all pages and drops words nobody uses any more. */
export async function rebuildWords(db: Db): Promise<void> {
  // Saves carry the time of the application, which can differ a little from that of the database.
  const { rows } = await sql<{ since: Date }>`select now() - interval '5 minutes' as since`.execute(db)
  await db.transaction().execute(async (trx) => {
    await sql`create temporary table current_words on commit drop as
      select word from ts_stat($$select case when s.language = 'simple'::regconfig then d.search_vector
          else page_search_vector('simple', d.search_text) end
        from page_docs d join pages p on p.id = d.page_id join spaces s on s.id = p.space_id$$)
      union select word from ts_stat($$select to_tsvector('simple', title) from pages$$)`.execute(trx)
    await sql`insert into search_words (word) select word from current_words order by word
      on conflict do nothing`.execute(trx)
    await sql`delete from search_words s where not exists (select 1 from current_words c where c.word = s.word)`.execute(
      trx,
    )
  })
  // Pages that were saved meanwhile had added their words already, and the step above has dropped them again.
  const { since } = rows[0]!
  await insertWords(sql`d.updated_at >= ${since}`, sql`p.updated_at >= ${since}`).execute(db)
}
