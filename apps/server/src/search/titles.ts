import { type RawBuilder, sql } from 'kysely'
import type { Actor } from '../core/actor.ts'
import type { Db } from '../db/index.ts'
import { visible } from '../permissions/index.ts'
import { similar } from './expand.ts'
import { candidates, escapeLike, phrases, prepareQuery } from './query.ts'

export interface TitleRow {
  id: string
  title: string
  icon: string | null
  space_id: string
  kind: 'page' | 'database'
  database_id: string | null
}

/**
 * Quick switcher and mentions: titles that start with or contain the text or its words, also with typing errors.
 * Pages the person opened lately come first; without text the list is just the pages opened last.
 */
export async function searchTitles(db: Db, actor: Actor, q: string, limit: number): Promise<TitleRow[]> {
  const userId = actor.userId
  const visits = userId
    ? sql`left join page_visits v on v.page_id = p.id and v.user_id = ${userId}::uuid`
    : sql`left join (select null::uuid as page_id, null::timestamptz as visited_at) v on false`
  // Recent visits count most in the first days and fade within a month.
  const recency: RawBuilder<number> = sql`coalesce(greatest(0, 1 - extract(epoch from now() - v.visited_at) / 2592000), 0)`
  if (q === '') {
    const { rows } = await sql<TitleRow>`select p.id, p.title, p.icon, p.space_id, p.kind, p.database_id
      from pages p ${visits}
      where p.deleted_at is null and not p.is_template and ${visible(actor, 'view', 'p.access_root')}
      order by v.visited_at desc nulls last, p.updated_at desc, p.id
      limit ${limit}`.execute(db)
    return rows
  }
  const query = await prepareQuery(db, actor, q)
  const mistyped = await similar(db, query.needed, query.languages)
  const all = 2 ** query.needed.length - 1
  const { rows } = await sql<TitleRow>`with ${candidates(query, true, mistyped)}
    select p.id, p.title, p.icon, p.space_id, p.kind, p.database_id
    from found c join pages p on p.id = c.id ${visits}
    where c.loose = ${all}::int and p.deleted_at is null and not p.is_template
      and ${visible(actor, 'view', 'p.access_root')} ${phrases(
        query.terms.map((one) => one.term),
        null,
      )}
    order by (case when c.strict = ${all}::int then 1 else 0 end)
        + (case when p.title ilike ${`${escapeLike(query.plain)}%`} then 1 else 0 end) * 0.5
        + word_similarity(${query.plain}, p.title) + ${recency} * 0.6 desc,
      p.updated_at desc, p.id
    limit ${limit}`.execute(db)
  return rows
}
