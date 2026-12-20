import { CsvError } from './error.ts'

export interface DecodedCsv {
  text: string
  /** Name of the encoding in small letters, such as `utf-8`. */
  encoding: string
  /** The file does not say its encoding, and others were possible: people should look at the letters. */
  guessed: boolean
}

const refuse = (): never => {
  throw new CsvError(
    'encoding',
    'The letters of this file cannot be read for certain. Save it as "CSV UTF-8" and try again.',
  )
}

function decode(bytes: Uint8Array, label: string): string {
  let text: string
  try {
    text = new TextDecoder(label, { fatal: true }).decode(bytes)
  } catch {
    return refuse()
  }
  // Text has no such characters: the file is something else, or written in another encoding.
  return text.includes('\0') ? refuse() : text
}

function byteOrderMark(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8'
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  return null
}

/** UTF-16 without a mark: separators, digits and most western letters have a zero in one half of their two bytes. */
function zeroBytes(bytes: Uint8Array): string | null {
  const zeros = [0, 0]
  const sample = bytes.subarray(0, 4096)
  for (const [i, byte] of sample.entries()) if (byte === 0) zeros[i % 2]!++
  const [even, odd] = zeros as [number, number]
  if (even + odd === 0 || bytes.length % 2 !== 0) return null
  if (even === 0 && odd > sample.length / 8) return 'utf-16le'
  if (odd === 0 && even > sample.length / 8) return 'utf-16be'
  return null
}

/** The letters beyond ASCII that western European languages need. Icelandic and Czech are left out on purpose. */
const WESTERN = 'ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÑÒÓÔÕÖØÙÚÛÜŒŸàáâãäåæçèéêëìíîïñòóôõöøùúûüÿœß'

/**
 * What text in Windows-1252 does not look like. Each of these is how letters of another old encoding come out: German
 * in DOS or on an old Mac, Polish, Czech, Turkish, Greek, Russian and so on.
 */
const FOREIGN_SIGNS: readonly RegExp[] = [
  // Bytes without a meaning in Windows-1252.
  /[\u0080-\u009f]/,
  new RegExp(`(?![${WESTERN}ªº])[^\\P{L}a-zA-Z]`, 'u'),
  // Words of such letters alone.
  new RegExp(`[${WESTERN}]{3}`),
  // Capital letters in the middle of a word, and one that begins none.
  /\p{Ll}[À-ÖØ-ÞŒŸ]|Ÿ\p{Ll}/u,
  // The German ß of DOS after a vowel, as in `Straáe`.
  /aá|[eiou]áe/iu,
  // Only old Macs end lines like this, and their letters are others.
  /\r(?!\n)/,
  // Several signs in a row, apart from paragraphs and quotation marks.
  /(?!§§|««|»»)[¢-¾×÷]{2}/,
  // Signs in the middle of a word, apart from apostrophes, the Catalan dot and dashes.
  /[\p{L}ªº][^\p{L}\p{N}\s\x21-\x7e’‘´·–—­ ][\p{L}ªº]/u,
  /\p{L}[ªº]\p{L}/u,
  // `m²` and `m³` are units, other letters have no such digits.
  /[^\P{L}m][¹²³]|[¹²³]\p{L}/u,
  /[¤¦¨¯¸]/,
  // These stand before few letters in Portuguese, and before many where they mean something else.
  /õ(?!e)|ã(?![oes]|\P{L}|$)/iu,
]

const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0

/** Whether text read as Windows-1252 makes sense. Better to refuse a file than to damage its letters silently. */
const looksWestern = (text: string): boolean =>
  !FOREIGN_SIGNS.some((sign) => sign.test(text)) &&
  (!text.includes('¿') || text.includes('?')) &&
  // Most letters of these languages are plain ones.
  count(text, /[a-z]/gi) > count(text, /[À-ÿŒœŸ]/g)

/**
 * Decodes the bytes of a CSV file. A byte order mark decides, then `charset` (of the request), then the content: UTF-16,
 * UTF-8, or Windows-1252 as spreadsheets in western Europe write it. Throws `CsvError` for everything else.
 */
export function decodeCsv(bytes: Uint8Array, charset?: string): DecodedCsv {
  const known = byteOrderMark(bytes) ?? charset?.trim().toLowerCase()
  if (known) {
    const text = decode(bytes, known)
    return { text, encoding: new TextDecoder(known).encoding, guessed: false }
  }
  const wide = zeroBytes(bytes)
  if (wide) return { text: decode(bytes, wide), encoding: wide, guessed: true }
  try {
    return { text: decode(bytes, 'utf-8'), encoding: 'utf-8', guessed: false }
  } catch {
    const text = decode(bytes, 'windows-1252')
    return looksWestern(text) ? { text, encoding: 'windows-1252', guessed: true } : refuse()
  }
}
