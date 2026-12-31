/**
 * A link to a page has no text of its own, so the search text had a hole where it was: "see  in the plan". The search
 * text cannot hold the title instead: it changes, and the reader may not see that page. So it holds a mark: the sign
 * `↗` and the page id written in characters of the private use area, one for each hex digit. These are no letters for
 * the full-text index (`page_search_vector` removes them as well, whatever the locale of the database), and the answer
 * of a search writes the title of the page there, if the reader may see it, or the sign alone.
 *
 * `docs` writes the marks when it derives the search text and `search` reads them, so the format belongs to neither.
 */

export const LINK_SIGN = '↗'
const FIRST = 0xe000
const MARK = new RegExp(`${LINK_SIGN}([\\u{E000}-\\u{E00F}]{32})`, 'gu')
/** Digits of a mark that a cut snippet has left without their start, or the start without all of them. */
const REST = /[\u{E000}-\u{E00F}]+/gu

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i

/** The mark for a link to this page; just the sign for something that is no page id. */
export function linkMark(pageId: string): string {
  if (!UUID.test(pageId)) return LINK_SIGN
  const digits = pageId.toLowerCase().replaceAll('-', '')
  return LINK_SIGN + [...digits].map((digit) => String.fromCodePoint(FIRST + Number.parseInt(digit, 16))).join('')
}

const idOf = (digits: string): string => {
  const hex = [...digits].map((char) => (char.codePointAt(0)! - FIRST).toString(16)).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** The pages that marks in these texts link to. */
export const linkedIn = (texts: readonly string[]): string[] => [
  ...new Set(texts.flatMap((text) => [...text.matchAll(MARK)].map((match) => idOf(match[1]!)))),
]

/** `<<` and `>>` mark the hits in a snippet; a title must not look like one. */
const plain = (title: string) => (title.trim() || 'Untitled').replaceAll(/<<|>>/g, (signs) => signs[0]!)

/** The text with the title of each linked page that `titles` has, and the sign alone for the others. */
export const withLinks = (text: string, titles: ReadonlyMap<string, string>): string =>
  text
    .replaceAll(MARK, (_mark, digits: string) => {
      const title = titles.get(idOf(digits))
      return title === undefined ? LINK_SIGN : `${LINK_SIGN}${plain(title)}`
    })
    .replaceAll(REST, '')
