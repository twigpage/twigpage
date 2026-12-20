import * as Y from 'yjs'

// biome-ignore lint/suspicious/noExplicitAny: the event type of a Yjs type is of no interest here.
type AnyType = Y.AbstractType<any>

/**
 * Whether a text has everything that another one has: then a copy of a block with the smaller text can go, and nothing
 * anybody wrote is gone with it.
 *
 * Whole words are compared, in their order. Letters alone are not enough: those of `an` are also in `plain text`, and a
 * word somebody typed into one copy was then taken for a part of a longer one in the other copy. One word may be the
 * beginning of the one in the larger text, because somebody was typing it when the copy was made. Not if the author of
 * the copy typed it themselves (`isTyped`, see `own-words.ts`): then it is another word.
 *
 * Both texts are given in signs: text as it is, and one sign that is no letter for everything else (see `read` in
 * `rescue.ts` and `signsOf` in `repair-blocks.ts`).
 */
export function isWithin(
  small: string,
  large: string,
  isTyped: (from: number, to: number) => boolean = () => false,
): boolean {
  const matches = [...small.matchAll(WORDS)]
  const wanted = matches.map(([word]) => word)
  const areTyped: boolean[] = []
  const isCopied = (at: number) => {
    const { index } = matches[at]!
    areTyped[at] ??= isTyped(index, index + wanted[at]!.length)
    return !areTyped[at]
  }
  // How many of them are found, from the first on: each whole, and with one of them begun only.
  let whole = 0
  let begun = 0
  for (const word of wordsOf(large)) {
    const isWhole = word === wanted[whole]
    const isBegun = whole < wanted.length && word.startsWith(wanted[whole]!) && (isWhole || isCopied(whole))
    begun = Math.max(word === wanted[begun] ? begun + 1 : begun, isBegun ? whole + 1 : 0)
    if (isWhole) whole++
  }
  return Math.max(whole, begun) >= wanted.length
}

/** Words, and every other sign for itself. Spaces say nothing. */
const WORDS = /[\p{L}\p{M}\p{N}_]+|[^\p{L}\p{M}\p{N}_\s]/gu
const wordsOf = (text: string): string[] => text.match(WORDS) ?? []

/** Attributes that only say how a block looks. Any other text in an attribute is content: the file of an image, a link. */
const LOOKS = new Set(['id', 'backgroundColor', 'textColor', 'textAlignment', 'language', 'icon'])

/**
 * The same for what is not text: whether the images, links, formulas and embedded things of an element, which are in
 * attributes, are all in the other one too.
 */
export function areAttributesWithin(small: AnyType, large: AnyType): boolean {
  const wanted = attributesIn(small)
  if (wanted.length === 0) return true
  const there = new Set(attributesIn(large))
  return wanted.every((attribute) => there.has(attribute))
}

function attributesIn(type: AnyType, found: string[] = []): string[] {
  if (type instanceof Y.XmlElement)
    for (const [name, value] of Object.entries(type.getAttributes() as Record<string, unknown>))
      if (typeof value === 'string' && value !== '' && !LOOKS.has(name)) found.push(`${name} ${value}`)
  if (type instanceof Y.XmlFragment) for (const child of type.toArray()) attributesIn(child, found)
  return found
}
