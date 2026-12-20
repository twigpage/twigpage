import { sql } from 'kysely'
import type { Db } from '../db/index.ts'
import { placeIn, resembles, spellings, swaps, type Term } from './terms.ts'

/**
 * Turns the terms of a search into queries for the full-text index, from strict to loose. Parts of words and words with
 * typing errors come from the word list, which also has the words of pages the person may not see. Nothing of that may
 * show, so three things must stay as they are:
 *
 * - There is no limit on the words taken from the list. With one, words of hidden pages would push others out.
 * - Words from the list only find pages. The order of the hits depends on what was typed, never on these words.
 * - Which terms a hit needs is decided without the list.
 */

/** A term as tsquery texts. */
export interface Expanded {
  term: Term
  /** The word itself, in the form each language gives it, or the code as typed. */
  exact: string
  /** Also other forms and spellings, and words that begin with it. Finds everything that `exact` finds. */
  near: string
  /** One query per word of the list that contains the term, such as a compound word. */
  words: string[]
  /** Not needed for a hit, it only raises the rank: `the`, `how`, `und`, or one word too many. */
  optional: boolean
  /** A phrase of nothing but small words: some languages leave all of them out, so the index cannot find it. */
  unindexed: boolean
}

/** Words shorter than this are only searched as they are: too many words begin with two letters. */
const MIN_START = 3
/** Shorter words occur inside too many others: `api` in `rapid`. */
export const MIN_INSIDE = 4
/** A shorter stem belongs to too many words when it comes from another language than that of the text. */
const MIN_STEM = 4
/** A question in many words still has only a few that matter; each one costs a lookup. */
const MAX_NEEDED = 12

/** The languages of the app. Their small words and word forms are known also where a space has no language set. */
const APP_LANGUAGES = ['english', 'german']

const quoted = (word: string) => `'${word.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
const startsWith = (word: string) => `${quoted(word)}:*`
export const anyOf = (queries: readonly string[]): string => {
  const given = [...new Set(queries)].filter((query) => query !== '')
  return given.length > 1 ? `(${given.map((query) => `(${query})`).join(' | ')})` : (given[0] ?? '')
}
export const allOf = (queries: readonly string[]): string => {
  const given = [...new Set(queries)].filter((query) => query !== '')
  return given.map((query) => `(${query})`).join(' & ')
}

/** A stem as tsquery without its quotes. */
const bare = (stem: string) => stem.replace(/^'(.*)'$/, '$1')
const withoutMarks = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '')

/**
 * The word without its ending, for finding it in compound words: `Rechnungen` is in `Reisekostenabrechnung`, `Häuser`
 * in `Kühlhaus`. Only if a short ending goes and much remains; `organ` is not what `organization` means.
 */
function basesOf(word: string, stems: readonly string[]): string[] {
  const bases = stems.flatMap((stem) => {
    const start = word.slice(0, stem.length)
    const ending = word.length - stem.length
    // Some languages also take the marks off: `haus` is the stem of `häuser`.
    const same = withoutMarks(start) === withoutMarks(stem)
    return same && stem.length >= MIN_STEM && ending > 0 && ending <= 2 ? [start, stem] : []
  })
  return [...new Set(bases)]
}
/** Four letters, such as `pump` of `Pumpen`, also begin or end many other words: only an ending may follow them. */
const hasBase = (word: string, base: string) =>
  base.length > MIN_STEM || word.length - word.lastIndexOf(base) - base.length <= 2

type Stems = (text: string, language: string) => string

/** Each text as tsquery in each language, by text and language. Empty for words the language leaves out. */
async function stemmed(db: Db, texts: readonly string[], languages: readonly string[]): Promise<Stems> {
  const { rows } = await sql<{ text: string; language: string; query: string }>`
    select t.text, l.language, phraseto_tsquery(l.language::regconfig, t.text)::text as query
    from unnest(${texts as string[]}::text[]) as t(text), unnest(${languages as string[]}::text[]) as l(language)`.execute(
    db,
  )
  const found = new Map(rows.map((row) => [`${row.language}:${row.text}`, row.query]))
  return (text, language) => found.get(`${language}:${text}`) ?? ''
}

const escapeLike = (text: string) => text.replaceAll(/[\\%_]/g, (c) => `\\${c}`)

/** Words of the list that contain the text, by text. */
async function containing(db: Db, texts: readonly string[]): Promise<Map<string, string[]>> {
  if (texts.length === 0) return new Map()
  const { rows } = await sql<{ text: string; words: string[] }>`
    select t.text, array(select word from search_words where word like t.pattern) as words
    from unnest(${texts as string[]}::text[], ${texts.map((text) => `%${escapeLike(text)}%`)}::text[])
      as t(text, pattern)`.execute(db)
  return new Map(rows.map((row) => [row.text, row.words]))
}

const NUMBER = /^\p{N}+$/u
/** A sign before a number belongs to it in the index: `-022` in `A5-022`, `+49` in a phone number. */
const signed = (number: string) => [quoted(`-${number}`), quoted(`+${number}`)]

/** A code as its parts one after the other. The index keeps the dash with a number: `A5-022` is `a5` and `-022`. */
function partsInOrder(term: Term, open: boolean): string {
  const digits = (text: string) => NUMBER.test(text)
  const { parts } = term
  if (parts.every((part) => digits(part.text)) && parts.every((part) => !part.sign.endsWith('-'))) return ''
  const named = parts.some((part) => !digits(part.text))
  return parts
    .map(({ text, sign }, i) => {
      const write = open && i === parts.length - 1 ? startsWith : quoted
      if (!digits(text)) return write(text)
      // After a dash the number carries it; the other way to write the code is `A5 022`.
      const dashed = i === 0 || sign.endsWith('-')
      return anyOf([
        ...(dashed && i > 0 && !named ? [] : [write(text)]),
        ...(dashed ? [write(`-${text}`)] : []),
        // A sign before the whole code is not part of it, but the index keeps that, too: `+49-170`.
        ...(i === 0 ? [write(`+${text}`)] : []),
      ])
    })
    .join(' <-> ')
}

const isSingle = (term: Term) => !term.text.includes(' ')

/** The words of the list that a term also means. */
function meant(term: Term, bases: readonly string[], parts: ReadonlyMap<string, string[]>): string[] {
  const inside = /^\p{L}/u.test(term.text) && term.text.length >= MIN_INSIDE
  const containingIt = (parts.get(term.text) ?? []).filter((word) => {
    const place = placeIn(word, term.text)
    // What is in quotes is a whole word.
    return place === 'whole' || (term.kind !== 'phrase' && (place === 'start' || inside))
  })
  const ofBase = bases.flatMap((base) => (parts.get(base) ?? []).filter((word) => hasBase(word, base)))
  return [...new Set([...containingIt, ...ofBase])]
}

/** Each word in the forms the index has of it: the list has the words as they are written, the index their stems. */
async function formsIn(
  db: Db,
  words: readonly string[],
  languages: readonly string[],
): Promise<(word: string) => string[]> {
  const stem = await stemmed(db, [...new Set(words)], languages)
  return (word) => languages.map((language) => stem(word, language)).filter((query) => query !== '')
}

export async function expand(db: Db, terms: readonly Term[], languages: readonly string[]): Promise<Expanded[]> {
  const foreign = APP_LANGUAGES.filter((language) => !languages.includes(language))
  const texts = [...new Set(terms.flatMap((term) => [term.text, ...spellings(term.text)]))]
  const stem = await stemmed(db, texts, [...languages, ...foreign])
  const typed = terms
    .map((term) => (term.kind === 'phrase' ? typedPhrase(term, languages, stem) : typedWord(term, languages, stem)))
    .filter((one) => one.exact !== '' || one.unindexed)
  const chosen = choose(typed)

  const stems = (text: string) => [...languages, ...foreign].map((language) => bare(stem(text, language)))
  const looked = chosen
    .filter((one) => !one.optional && isSingle(one.term))
    .map(({ term }) => ({ term, bases: term.kind === 'word' ? basesOf(term.text, stems(term.text)) : [] }))
  const parts = await containing(
    db,
    [...new Set(looked.flatMap(({ term, bases }) => [term.text, ...bases]))].filter((text) => text.length >= MIN_START),
  )
  const found = new Map(looked.map(({ term, bases }) => [term, meant(term, bases, parts)]))
  const forms = await formsIn(db, [...found.values()].flat(), languages)
  return chosen.map((one) => {
    const words = (found.get(one.term) ?? []).map((word) => anyOf(forms(word).filter((form) => !begins(one, form))))
    return { ...one, words: words.filter((query) => query !== '') }
  })
}

/** Found by the beginning of the word already. */
const begins = ({ term }: Expanded, form: string) => term.kind === 'word' && bare(form).startsWith(term.text)

/** Marks the terms that a hit does not need. Phrases and codes say more than words, so they are never too many. */
function choose(typed: readonly Expanded[]): Expanded[] {
  // A search for nothing but small words needs them.
  const all = typed.every((one) => one.optional) ? typed.map((one) => ({ ...one, optional: false })) : typed
  const important = (one: Expanded) => (one.term.kind === 'word' ? 1 : 0)
  const needed = new Set(
    all
      .filter((one) => !one.optional)
      .sort((a, b) => important(a) - important(b))
      .slice(0, MAX_NEEDED),
  )
  return all.map((one) => ({ ...one, optional: !needed.has(one) }))
}

/** What is in quotes is compared with the text afterwards; here it only has to be among the candidates. */
function typedPhrase(term: Term, languages: readonly string[], stem: Stems): Expanded {
  const stems = languages.map((language) => stem(term.text, language))
  const query = anyOf([
    ...stems,
    ...(NUMBER.test(term.text) ? signed(term.text) : []),
    isSingle(term) ? partsInOrder(term, false) : '',
  ])
  return { term, exact: query, near: query, words: [], optional: false, unindexed: stems.includes('') }
}

function typedWord(term: Term, languages: readonly string[], stem: Stems): Expanded {
  const { text } = term
  const code = term.kind === 'code'
  const stems = languages.map((language) => stem(text, language))
  const foreign = APP_LANGUAGES.map((language) => stem(text, language))
  const exact = anyOf([
    ...stems,
    ...(NUMBER.test(text) ? signed(text) : []),
    ...(code ? [partsInOrder(term, false)] : []),
  ])
  const near = anyOf([
    exact,
    ...(code ? [] : foreign.filter((query) => bare(query).length >= MIN_STEM)),
    ...spellings(text).flatMap((other) => languages.map((language) => stem(other, language))),
    code ? partsInOrder(term, true) : text.length >= MIN_START ? startsWith(text) : '',
  ])
  return { term, exact, near, words: [], optional: !code && [...stems, ...foreign].includes(''), unindexed: false }
}

/**
 * Per term, one query for each word of the list that is the same word with typing errors or in another form. A code
 * also matches where its parts stand apart. Only for searches that found little without.
 */
export async function similar(
  db: Db,
  expanded: readonly Expanded[],
  languages: readonly string[],
): Promise<string[][]> {
  const wanted = expanded.filter(({ term }) => term.kind !== 'phrase').flatMap(({ term }) => term.parts)
  const texts = [...new Set(wanted.map((part) => part.text))].filter(
    (text) => text.length > MIN_INSIDE && !/\p{N}/u.test(text),
  )
  const found = texts.length ? await similarWords(db, texts, languages) : new Map<string, string[]>()
  return expanded.map(({ term }) => {
    if (term.kind === 'word') return found.get(term.text) ?? []
    if (term.kind === 'phrase') return []
    const apart = term.parts.map(({ text }) => anyOf([quoted(text), ...(NUMBER.test(text) ? signed(text) : [])]))
    return [
      allOf(apart),
      // One part may have typing errors.
      ...term.parts.flatMap(({ text }, i) => (found.get(text) ?? []).map((word) => allOf(apart.with(i, word)))),
      // `v2.4.1` and `2.4.1` are one version.
      ...(/^v\p{N}/u.test(term.text) ? [quoted(term.text.slice(1))] : []),
    ]
  })
}

async function similarWords(
  db: Db,
  texts: readonly string[],
  languages: readonly string[],
): Promise<Map<string, string[]>> {
  const known = [...new Set([...languages, ...APP_LANGUAGES])].filter((language) => language !== 'simple')
  const { rows } = await sql<{ text: string; stems: string[]; word: string | null; word_stems: string[] | null }>`
    with t as (
      select text, array(select phraseto_tsquery(l::regconfig, text)::text
        from unnest(${known}::text[]) with ordinality as l(l, n) order by n) as stems
      from unnest(${texts as string[]}::text[]) as text
    )
    select t.text, t.stems, w.word, array(select phraseto_tsquery(l::regconfig, w.word)::text
        from unnest(${known}::text[]) with ordinality as l(l, n) order by n) as word_stems
    from t left join lateral (
      select word from search_words where word % t.text and abs(length(word) - length(t.text)) <= 4
      union select word from search_words where word = any(${texts.flatMap(swaps)}::text[])
    ) w on true`.execute(db)
  const result = new Map<string, string[]>(texts.map((text) => [text, []]))
  for (const { text, stems, word, word_stems } of rows) {
    // What begins with the word as typed is found without.
    if (word === null || word.startsWith(text)) continue
    const sameForm = stems.some((stem, i) => bare(stem).length >= MIN_STEM && stem === word_stems?.[i])
    if (sameForm || [text, ...stems.map(bare)].some((form) => resembles(form, word))) result.get(text)!.push(word)
  }
  const forms = await formsIn(db, [...result.values()].flat(), languages)
  return new Map([...result].map(([text, words]) => [text, words.map((word) => anyOf(forms(word)))]))
}

/**
 * The words of the queries without what connects them, for ranking. A word that is there both as it is and as the
 * beginning of others counts as `kept` says: the database would pick one of the two.
 */
export function wordsOf(queries: readonly string[], kept: 'whole' | 'start'): string {
  const words = new Map<string, boolean>()
  for (const query of queries)
    for (const [, word, open] of query.matchAll(/('(?:[^'\\]|''|\\.)*')(:\*)?/gsu)) {
      const before = words.get(word!)
      words.set(word!, before === undefined ? !!open : kept === 'start' ? before || !!open : before && !!open)
    }
  return [...words].map(([word, open]) => (open ? `${word}:*` : word)).join(' | ')
}
