import type { RelatedPage, SearchMatch } from '@twigpage/schema/api'
import { type RawBuilder, sql } from 'kysely'
import type { Actor } from '../core/actor.ts'
import { linkedIn, withLinks } from '../core/link-marks.ts'
import type { Db } from '../db/index.ts'
import { visible, visibleAncestors } from '../permissions/index.ts'
import { type Expanded, expand, MIN_INSIDE, similar, wordsOf } from './expand.ts'
import { type Term, termsOf, withoutQuotes } from './terms.ts'

export interface SearchOptions {
  q: string
  spaceId?: string | undefined
  under?: string | undefined
  titlesOnly: boolean
  editedAfter?: string | undefined
  editedBy?: string | undefined
  limit: number
  offset: number
}

export interface SearchRow {
  /** Words of the search that a page with only some of them does not have, as they were typed. */
  missing?: string[]
  id: string
  title: string
  icon: string | null
  space_id: string
  kind: 'page' | 'database'
  database_id: string | null
  updated_at: Date
  snippet: string
  match: SearchMatch
}

const SNIPPET_CHARS = 180
/** Characters of a text that the snippet is taken from: marking words in all of a long text takes too long. */
const SNIPPET_TEXT = sql.lit(20_000)
const HEADLINE = sql.lit('StartSel=<<, StopSel=>>, MaxWords=30, MinWords=12, MaxFragments=2, FragmentDelimiter= … ')

/**
 * With fewer pages than this that have all words, the search also looks for typing errors and for pages with most of the
 * words. Only pages the person may see count: otherwise the missing or added hits would tell that a hidden page has
 * the words.
 */
const ENOUGH = 3

export const escapeLike = (text: string) => text.replaceAll(/[\\%_]/g, (c) => `\\${c}`)

/** The words of a title. The index `pages_title_words_idx` needs exactly this expression. */
export const titleWords = (alias: string) => sql`to_tsvector('simple', ${sql.ref(`${alias}.title`)})`
export const tsquery = (text: string) => sql`${text}::tsquery`

const escapeRegex = (text: string) => text.replaceAll(/[\\^$.*+?()[\]{}|]/g, (c) => `\\${c}`)

/**
 * A phrase as typed. The index knows stems and leaves out small words, so it only finds candidates. Between the words
 * there may be a line break or a comma; at both ends no word or number may go on.
 */
function phrasePattern(phrase: string): string {
  const edge = (char: string) => (/\p{N}/u.test(char) ? '[[:digit:]]' : /\p{L}/u.test(char) ? '[[:alpha:]]' : null)
  const [first, last] = [edge(phrase[0]!), edge(phrase.at(-1)!)]
  const words = phrase.split(' ').map(escapeRegex)
  return `${first ? `(?<!${first})` : ''}${words.join('\\W+')}${last ? `(?!${last})` : ''}`
}

/**
 * The languages of the spaces in which the actor sees pages. A language that only hidden spaces have must not change
 * what is found.
 */
async function languagesFor(db: Db, actor: Actor): Promise<string[]> {
  const { rows } = await sql<{ language: string }>`select distinct s.language::text as language from spaces s
    where s.deleted_at is null and (${visible(actor, 'view', 's.id')}
      or exists (select 1 from pages p where p.space_id = s.id and p.deleted_at is null
        and ${visible(actor, 'view', 'p.access_root')}))`.execute(db)
  return [...new Set(['simple', ...rows.map((row) => row.language).sort()])]
}

export interface PreparedQuery {
  /** The query without quotes, for comparing it with whole titles. */
  plain: string
  languages: string[]
  terms: Expanded[]
  /** The terms a hit needs and the index knows. The others, such as `the`, only raise its rank. */
  needed: Expanded[]
  /** A phrase of small words when there is nothing else to go by. Comparing texts is slow, but then the only way. */
  compared: Term | null
}

export async function prepareQuery(db: Db, actor: Actor, q: string): Promise<PreparedQuery> {
  const languages = await languagesFor(db, actor)
  const terms = await expand(db, termsOf(q), languages)
  const needed = terms.filter((one) => !one.optional && !one.unindexed)
  const compared = needed.length === 0 ? (terms.find((one) => one.unindexed)?.term ?? null) : null
  return { plain: withoutQuotes(q) || q, languages, terms, needed, compared }
}

const isPhrase = ({ term }: Expanded) => term.kind === 'phrase'

/** The quoted phrases must be there word for word, in the title or in the text. */
export const phrases = (terms: readonly Term[], text: RawBuilder<unknown> | null): RawBuilder<unknown> =>
  sql.join(
    terms
      .filter((term) => term.kind === 'phrase')
      .map(({ text: phrase }) => {
        const pattern = phrasePattern(phrase)
        return text ? sql`and (p.title ~* ${pattern} or ${text} ~* ${pattern})` : sql`and p.title ~* ${pattern}`
      }),
    sql` `,
  )

const allBits = (count: number) => 2 ** count - 1
const contains = (alias: string, plain: string) => sql`${sql.ref(`${alias}.title`)} ilike ${`%${escapeLike(plain)}%`}`

/** The title has the text as typed, at the beginning of a word: `art` is in `Modern art` and `Articles`, not in `Party`. */
const beginsInTitle = (alias: string, plain: string) =>
  sql`${sql.ref(`${alias}.title`)} ~* ${`${/^[\p{L}\p{N}]/u.test(plain) ? '(?<![[:alnum:]])' : ''}${escapeRegex(plain)}`}`

/**
 * The candidate pages: `found` with the id and, as bits, which of the needed terms a page has as typed (`exact`), which
 * in some form (`strict`) and which at least with typing errors (`loose`); `titled` says that one of them is in the
 * title. All of that comes from the index: to unpack the search vector of every hit takes much longer.
 *
 * `mistyped` holds the extra words per term for the second attempt, which also takes pages with most of the terms;
 * without it a page needs all. Phrases are always needed.
 *
 * Every word of the list is asked for by itself: there can be any number of them, and one query only holds 1 MB.
 */
export function candidates(
  { plain, needed, compared }: PreparedQuery,
  titlesOnly: boolean,
  mistyped?: readonly string[][],
  some = false,
): RawBuilder<unknown> {
  const pattern = compared && phrasePattern(compared.text)
  const all = sql`${allBits(needed.length)}::int`
  const asked = needed.flatMap(({ exact, near, words }, i) => {
    const bit = 2 ** i
    return [
      { exact: bit, strict: bit, loose: bit, query: exact },
      ...(near === exact ? [] : [{ exact: 0, strict: bit, loose: bit, query: near }]),
      ...words.map((query) => ({ exact: 0, strict: bit, loose: bit, query })),
      ...(mistyped?.[i] ?? []).map((query) => ({ exact: 0, strict: 0, loose: bit, query })),
    ]
  })
  const fixed = needed.reduce((sum, one, i) => sum + (isPhrase(one) ? 2 ** i : 0), 0)
  const enough = some
    ? sql`bit_or(c.loose) <> 0 and bit_or(c.loose) & ${fixed}::int = ${fixed}::int`
    : mistyped
      ? sql`bit_count(bit_or(c.loose)::bit(16)) >= ${Math.floor(needed.length / 2) + 1}
        and bit_or(c.loose) & ${fixed}::int = ${fixed}::int`
      : sql`bit_or(c.loose) = ${all}`
  // Letters inside a word of the title are a hit, but a poor one if they are few.
  const inside = plain.length < MIN_INSIDE ? sql`0` : all
  const inTitle = pattern
    ? sql`select id, 0, 0, 0, true from pages where title ~* ${pattern}`
    : sql`select id, case when ${beginsInTitle('pages', plain)} then ${all} else 0 end,
        case when ${beginsInTitle('pages', plain)} then ${all} else ${inside} end, ${all}, true
        from pages where ${contains('pages', plain)}`
  const inText = pattern
    ? sql`select page_id, 0, 0, 0, false from page_docs where search_text ~* ${pattern}`
    : sql`select d.page_id, a.exact, a.strict, a.loose, false
        from asked a join page_docs d on d.search_vector @@ a.query`
  const branches = [
    // A title with the whole query has all its words: with `some`, no page the actor may see has that.
    ...(some ? [] : [inTitle]),
    sql`select p.id, a.exact, a.strict, a.loose, true from asked a join pages p on ${titleWords('p')} @@ a.query`,
    ...(titlesOnly ? [] : [inText]),
  ]
  const column = (name: 'exact' | 'strict' | 'loose') => sql`${asked.map((one) => one[name])}::int[]`
  return sql`words as materialized (
      select exact, strict, loose, query::tsquery as query, n
      from unnest(${column('exact')}, ${column('strict')}, ${column('loose')},
        ${asked.map((one) => one.query)}::text[]) with ordinality as w(exact, strict, loose, query, n)
    ),
    -- Some words in one lookup are faster than each alone.
    asked as materialized (
      select exact, strict, loose, string_agg('(' || query::text || ')', ' | ')::tsquery as query from words
      group by exact, strict, loose, n / 50
    ),
    found as materialized (
      select c.id, bit_or(c.exact) as exact, bit_or(c.strict) as strict, bit_or(c.loose) as loose,
        bool_or(c.titled) as titled
      from (${sql.join(branches, sql` union all `)}) c(id, exact, strict, loose, titled)
      group by c.id having ${enough}
    )`
}

function filtersOf(options: SearchOptions): RawBuilder<unknown> {
  const filters: RawBuilder<unknown>[] = []
  if (options.spaceId) filters.push(sql`and p.space_id = ${options.spaceId}::uuid`)
  if (options.under)
    filters.push(sql`and p.id in (with recursive below as (
        select id from pages where id = ${options.under}::uuid
        union select c.id from pages c join below on c.parent_id = below.id where c.deleted_at is null
      ) select id from below)`)
  if (options.editedAfter) filters.push(sql`and greatest(p.updated_at, d.updated_at) >= ${options.editedAfter}::date`)
  if (options.editedBy)
    filters.push(sql`and (p.updated_by = ${options.editedBy}::uuid or p.created_by = ${options.editedBy}::uuid
      or exists (select 1 from page_pending_authors a where a.page_id = p.id and a.user_id = ${options.editedBy}::uuid)
      or exists (select 1 from page_versions pv where pv.page_id = p.id
        and pv.authors @> ${JSON.stringify([{ userId: options.editedBy }])}::jsonb))`)
  return sql.join(filters, sql` `)
}

/** `<<` and `>>` around the first place where the text contains the query, for matches without full-text hits. */
function markPart(text: string, q: string): string {
  const at = text.toLowerCase().indexOf(q.toLowerCase())
  if (at < 0) return text.slice(0, SNIPPET_CHARS)
  const start = Math.max(0, at - 60)
  const prefix = start > 0 ? '…' : ''
  const end = Math.min(text.length, at + q.length + SNIPPET_CHARS - 60)
  return `${prefix}${text.slice(start, at)}<<${text.slice(at, at + q.length)}>>${text.slice(at + q.length, end)}${end < text.length ? '…' : ''}`
}

/** A code is several words for the index, which marks each of them: `<<A5>><<-022>>` reads better in one piece. */
const joinMarks = (snippet: string) => snippet.replaceAll(/>>([-_./]?)<</g, '$1')

/**
 * The index finds a code by its parts, and marks each of them wherever it is: `A5` also in `A5-022` when the search was
 * for `A5-139`. A mark around nothing but a part of a code that was searched for is taken away, unless the part was
 * searched for by itself as well.
 */
function unmarkParts(snippet: string, terms: readonly Expanded[]): string {
  const codes = terms.filter(({ term }) => term.parts.length > 1 && !term.text.includes(' '))
  if (codes.length === 0) return snippet
  const searched = new Set(terms.map(({ term }) => term.text))
  const parts = new Set(
    codes
      .flatMap(({ term }) => term.parts.flatMap(({ text, sign }) => [text, `${sign}${text}`]))
      .filter((part) => !searched.has(part)),
  )
  return snippet.replaceAll(/<<(.*?)>>/gs, (marked, inner: string) => (parts.has(inner.toLowerCase()) ? inner : marked))
}

/** How well a page fits: 4 = all words as typed, 3 = all words in some form, 2 = with typing errors, 1 = most words. */
const MATCH: Record<number, SearchMatch> = { 4: 'complete', 3: 'complete', 2: 'similar', 1: 'partial' }

/**
 * Searches titles and text of the pages the actor may see. Permissions, filters and the total are part of the SQL, so
 * the total never counts hidden pages. Titles weigh twice as much as text; exact hits come before similar ones.
 */
export async function searchPages(
  db: Db,
  actor: Actor,
  options: SearchOptions,
): Promise<{ hits: SearchRow[]; total: number }> {
  const query = await prepareQuery(db, actor, options.q)
  const complete = await run(db, actor, options, query)
  if (complete.total >= ENOUGH || query.needed.length === 0) return complete
  const mistyped = await similar(db, query.needed, query.languages)
  // A single term without other spellings finds the same again.
  if (query.needed.length === 1 && mistyped[0]!.length === 0) return complete
  const most = await run(db, actor, options, query, mistyped)
  // No page has all words, nor most of them, as in a question with words the pages do not use: then the pages with
  // the words that say most. Whether this runs depends on visible pages only, like the step before.
  if (most.total > 0 || query.needed.length === 1) return most
  return run(db, actor, options, query, mistyped, true)
}

/**
 * How much the words a page has say, for `some`: a word that few of the found pages have says more than one that most
 * of them have. Counted among the pages the actor may see, so hidden pages change nothing; words that are not needed,
 * such as `the` or `und`, count nothing.
 */
function weightOf(count: number): RawBuilder<unknown> {
  if (count === 0) return sql`0::float8`
  const parts = Array.from(
    { length: count },
    (_, i) =>
      sql`case when s.bits & ${2 ** i}::int <> 0
        then ln(1 + s.n::float8 / count(*) filter (where s.bits & ${2 ** i}::int <> 0) over ()) else 0 end`,
  )
  return sql.join(parts, sql` + `)
}

/** `some`: pages with any of the needed words, ranked by `weightOf`. */
async function run(
  db: Db,
  actor: Actor,
  options: SearchOptions,
  query: PreparedQuery,
  mistyped?: string[][],
  some = false,
): Promise<{ hits: SearchRow[]; total: number }> {
  const { plain, terms, needed, compared } = query
  const all = sql`${allBits(needed.length)}::int`
  // Small words count here: `IT Support` means pages with both, although `it` is a small word.
  const asTyped = terms.map((one) => one.exact)
  const typed = tsquery(wordsOf(asTyped, 'whole'))
  const near = tsquery(wordsOf([...asTyped, ...needed.map((one) => one.near)], 'start'))
  // Pages with only a few of the words are ranked by what these words say, and ones that have far less are noise.
  const ranked = some
    ? sql`weighed as (
        select s.*, ${weightOf(needed.length)} as weight
        from (select s.*, count(*) over () as n from seen s) s
      ),
      ranked as (select w.*, w.weight as rank, max(w.weight) over () as top from weighed w),`
    : sql``
  const statement = sql<
    Omit<SearchRow, 'snippet' | 'match' | 'missing'> & {
      total: number
      text: string
      headline: string | null
      tier: number
      bits: number
    }
  >`
    with ${candidates(query, options.titlesOnly, mistyped, some)},
    -- Materialised, so that the permission filter runs on the few candidates and not as a join over all visible pages.
    seen as materialized (
      select p.id, bit_count(c.loose::bit(16)) as matched, max(bit_count(c.loose::bit(16))) over () as best,
        case ${all} when c.exact then 4 when c.strict then 3 when c.loose then 2 else 1 end as tier, c.titled,
        c.loose as bits
      from found c
        join pages p on p.id = c.id
        left join page_docs d on d.page_id = p.id
      where p.deleted_at is null and not p.is_template and ${visible(actor, 'view', 'p.access_root')}
        ${filtersOf(options)} ${phrases(
          terms.map((one) => one.term).filter((term) => term !== compared),
          // Asked for per candidate: as a joined column the database compares every text first.
          options.titlesOnly ? null : sql`(select t.search_text from page_docs t where t.page_id = c.id)`,
        )}
    ),
    ${ranked}
    matches as (
      select p.id, p.title, p.icon, p.space_id, p.kind, p.database_id,
        greatest(p.updated_at, coalesce(d.updated_at, p.updated_at)) as updated_at, c.tier, c.matched, c.bits,
        ${some ? sql`c.rank,` : sql``}
        case when c.titled then 2 * greatest(ts_rank(${titleWords('p')}, ${near}), word_similarity(${plain}, p.title))
            else 0 end
          + coalesce(ts_rank(d.search_vector, case when c.tier = 4 then ${typed} else ${near} end), 0) as score,
        count(*) over () as total
      from ${some ? sql`ranked` : sql`seen`} c
        join pages p on p.id = c.id
        left join page_docs d on d.page_id = p.id
      -- Pages with many of the words make those with few of them noise.
      where ${some ? sql`c.rank >= c.top / 2` : sql`c.matched >= c.best - 1`}
      order by tier desc, ${some ? sql`c.rank` : sql`matched`} desc, score desc, updated_at desc, p.id
      limit ${options.limit} offset ${options.offset}
    )
    select m.*, coalesce(left(d.search_text, ${SNIPPET_TEXT}), '') as text,
      case when strpos(together.headline, '<<') > 0 then together.headline
        else ts_headline(s.language, left(d.search_text, ${SNIPPET_TEXT}), here.some, ${HEADLINE}) end as headline
    from matches m left join page_docs d on d.page_id = m.id join spaces s on s.id = m.space_id
      -- What to mark: of all the words of the list only those on this page. The passage to show has all of its terms
      -- (each in one of its forms) if it can, as the answer to a question does; otherwise any of them.
      left join lateral (
        select string_agg(t.term, ' & ')::tsquery as every, string_agg(t.term, ' | ')::tsquery as some from (
          select '(' || string_agg('(' || w.query::text || ')', ' | ') || ')' from (
            select w.query, w.loose
            from words w, (select d.search_vector || ''::tsvector as vector offset 0) unpacked
            where unpacked.vector @@ w.query order by w.query::text limit 100
          ) w group by w.loose
        ) t(term)
      ) here on true
      left join lateral (
        select ts_headline(s.language, left(d.search_text, ${SNIPPET_TEXT}), here.every, ${HEADLINE}) as headline
      ) together on true
    order by m.tier desc, ${some ? sql`m.rank` : sql`m.matched`} desc, m.score desc, m.updated_at desc, m.id`
  const { rows } = await db.transaction().execute(async (tx) => {
    // For common words the planner prefers to read the whole table. It does not count the time for unpacking every
    // search vector, which makes that several times slower than the index.
    await sql`set local enable_seqscan = off`.execute(tx)
    return statement.execute(tx)
  })

  const total = rows[0] ? Number(rows[0].total) : 0
  if (rows.length === 0 && options.offset > 0) {
    // Past the end: the total still has to be right.
    const again = await run(db, actor, { ...options, offset: 0, limit: 1 }, query, mistyped, some)
    return { hits: [], total: again.total }
  }
  const missing = (bits: number) =>
    needed
      .flatMap((one, i) => (Number(bits) & (2 ** i) ? [] : [one.term.text]))
      .filter((text, i, all) => all.indexOf(text) === i)
  const snippets = rows.map((row) =>
    row.headline?.includes('<<') ? joinMarks(row.headline) : markPart(row.text, plain),
  )
  const titles = await linkTitles(db, actor, snippets)
  return {
    total,
    hits: rows.map((row, index) => ({
      id: row.id,
      title: row.title,
      icon: row.icon,
      space_id: row.space_id,
      kind: row.kind,
      database_id: row.database_id,
      updated_at: row.updated_at,
      snippet: unmarkParts(withLinks(snippets[index]!, titles), terms),
      match: MATCH[row.tier]!,
      ...(row.tier === 1 ? { missing: missing(row.bits) } : {}),
    })),
  }
}

/** Titles of the pages that snippets link to, as far as the actor may see them. */
async function linkTitles(db: Db, actor: Actor, snippets: readonly string[]): Promise<Map<string, string>> {
  const ids = linkedIn(snippets)
  if (ids.length === 0) return new Map()
  const rows = await db
    .selectFrom('pages')
    .select(['id', 'title'])
    .where('id', 'in', ids)
    .where('deleted_at', 'is', null)
    .where(visible(actor))
    .execute()
  return new Map(rows.map((row) => [row.id, row.title]))
}

/** Visible ancestors of a hit, outermost first, as the app shows them above the title. */
export async function ancestorsOf(db: Db, actor: Actor, pageId: string): Promise<RelatedPage[]> {
  const ids = await visibleAncestors(db, actor, pageId)
  if (ids.length === 0) return []
  const rows = await db.selectFrom('pages').select(['id', 'title', 'icon']).where('id', 'in', ids).execute()
  const byId = new Map(rows.map((row) => [row.id, row]))
  return ids.flatMap((id) => byId.get(id) ?? [])
}
