/**
 * What a search looks for, read from the text as typed: words, codes (words with signs or parts in them, such as
 * `A5-022`, `2.4.1` or `max_open_files`) and phrases in quotes. Nothing here asks the database.
 */

export interface Term {
  kind: 'word' | 'code' | 'phrase'
  /** In small letters. */
  text: string
  /** The letters and digits without the signs between them: `a5` and `022`. A word has one. */
  parts: Part[]
}
interface Part {
  text: string
  /** The sign before it, empty for the first part. */
  sign: string
}

const QUOTES = /[„“”«»‟]/g
const SEPARATORS = /[\s,;|()[\]{}<>"]+/u
const OUTER_SIGNS = /^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu
const PART = /([^\p{L}\p{N}\p{M}]*)([\p{L}\p{N}\p{M}]+)/gu

function termOf(text: string): Term | null {
  const trimmed = text.replace(OUTER_SIGNS, '')
  const parts = [...trimmed.matchAll(PART)].map((match) => ({ sign: match[1]!, text: match[2]! }))
  if (parts.length === 0) return null
  return { kind: parts.length === 1 ? 'word' : 'code', text: trimmed, parts }
}

/** All different terms, in the order they were typed, phrases first. */
export function termsOf(q: string): Term[] {
  const terms = new Map<string, Term>()
  const add = (term: Term | null) => {
    if (term) terms.set(`${term.kind}:${term.text}`, term)
  }
  const rest = q
    .toLowerCase()
    .replace(QUOTES, '"')
    .replace(/"([^"]*)"/g, (_all, phrase: string) => {
      const text = phrase.trim().replace(/\s+/g, ' ')
      const inner = termOf(text)
      if (inner) add({ kind: 'phrase', text, parts: inner.parts })
      return ' '
    })
  for (const token of rest.split(SEPARATORS)) add(termOf(token))
  return [...terms.values()]
}

/** The query without its quotes, for comparing it with a title as a whole. */
export const withoutQuotes = (q: string) => q.replace(QUOTES, '"').replaceAll('"', ' ').replace(/\s+/g, ' ').trim()

const isDigit = (char: string | undefined) => char !== undefined && /\p{N}/u.test(char)
const isLetter = (char: string | undefined) => char !== undefined && /[\p{L}\p{M}]/u.test(char)
/** Both belong to one word or one number: `2.4.1` ends in `2.4.1-rc1`, but not in `2.4.10`. */
const joined = (a: string | undefined, b: string | undefined) =>
  (isDigit(a) && isDigit(b)) || (isLetter(a) && isLetter(b))

export type Place = 'whole' | 'start' | 'inside'
const ORDER: readonly Place[] = ['whole', 'start', 'inside']

/** How an indexed word contains the text: as a whole between signs, at the start of a word, or inside one. */
export function placeIn(word: string, text: string): Place | null {
  let best: Place | null = null
  for (let at = word.indexOf(text); at >= 0; at = word.indexOf(text, at + 1)) {
    const starts = !joined(word[at - 1], text[0])
    const ends = !joined(text.at(-1), word[at + text.length])
    const place: Place = starts ? (ends ? 'whole' : 'start') : 'inside'
    if (!best || ORDER.indexOf(place) < ORDER.indexOf(best)) best = place
  }
  return best
}

// Spelling ------------------------------------------------------------------------------------------------------------

const TO_PAIRS: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss' }
const pairs = (text: string) => text.replace(/[äöüß]/g, (char) => TO_PAIRS[char]!)
const umlauts = (text: string) => text.replaceAll('ae', 'ä').replaceAll('oe', 'ö').replaceAll('ue', 'ü')
const plain = (text: string) => text.replaceAll('ß', 'ss').normalize('NFD').replace(/\p{M}/gu, '')

/** Other ways to write the same word: `kuehlhaus` for `kühlhaus`, `strasse` for `straße`, and back. */
export const spellings = (word: string): string[] =>
  [...new Set([pairs(word), umlauts(word), word.replaceAll('ss', 'ß')])].filter((other) => other !== word)

/**
 * Letters that may differ. In a short word one other letter makes another word (`cost` and `const`), so it must be
 * written right; a long one is still the same with two mistakes.
 */
export const mistakesAllowed = (word: string): number => {
  if (/\p{N}/u.test(word)) return 0
  const { length } = [...word]
  return length < 5 ? 0 : length < 12 ? 1 : 2
}

/** Letters to add, drop, change or swap with their neighbour to get from one word to the other. */
export function distance(a: string, b: string): number {
  const [x, y] = [[...a], [...b]]
  const rows = [Array.from({ length: y.length + 1 }, (_, j) => j)]
  for (let i = 1; i <= x.length; i++) {
    const row = [i]
    for (let j = 1; j <= y.length; j++) {
      const same = x[i - 1] === y[j - 1]
      row[j] = Math.min(rows[i - 1]![j]! + 1, row[j - 1]! + 1, rows[i - 1]![j - 1]! + (same ? 0 : 1))
      if (i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1])
        row[j] = Math.min(row[j]!, rows[i - 2]![j - 2]! + 1)
    }
    rows.push(row)
  }
  return rows[x.length]![y.length]!
}

/** True if `word` is `typed` with as many mistakes as its length allows. Umlauts may be written in any way. */
export function resembles(typed: string, word: string): boolean {
  const allowed = mistakesAllowed(typed)
  if (allowed === 0 || Math.abs(typed.length - word.length) > allowed + 2) return false
  return [pairs, plain].some((fold) => {
    const [a, b] = [fold(typed), fold(word)]
    // People rarely miss the first letter, and with another one it mostly is another word.
    return a[0] === b[0] && distance(a, b) <= allowed
  })
}

/** The word with two neighbouring letters swapped, for every pair: short words share too few trigrams with those. */
export const swaps = (word: string): string[] => {
  const chars = [...word]
  return chars.slice(1).map((_, i) => [...chars.slice(0, i), chars[i + 1]!, chars[i]!, ...chars.slice(i + 2)].join(''))
}
