/**
 * Spreadsheets run a cell that begins with one of these characters as a formula. The list is the one of the OWASP page
 * on CSV injection, with the full-width forms, plus `|` and `%`, which older programs take for commands.
 */
const FORMULA = /^[=+\-@\t\r\n|%＝＋－＠]/
/** Leading apostrophes, followed by what could be a formula. */
const PROTECTED = /^'+(?=[=+\-@\t\r\n|%＝＋－＠])/

/** A number with a sign is only a number, whatever its format: `-5`, `+1.234,56`, `-5 %`. */
const SIGNED_NUMBER = /^[+-]\d[\d.,]*( ?%)?$/
/** Digits and the marks of phone numbers. Some of these marks also calculate: `+49-30-123` is -104. */
const PHONE_CHARACTERS = /^\+[\d ()./-]+$/
/** Two numbers with nothing but a space between them are no calculation, so the cell stays the text it is. */
const NO_CALCULATION = /[\d)] +[(\d]/

const harmless = (text: string): boolean =>
  SIGNED_NUMBER.test(text) || (PHONE_CHARACTERS.test(text) && NO_CALCULATION.test(text))

/**
 * Text as a cell that no spreadsheet runs: an apostrophe goes in front of what could be a formula. Numbers and phone
 * numbers stay as they are, so that people can work with them. Text that has such an apostrophe of its own gets one
 * more, so that `unprotectCell` gives back exactly what was there.
 */
export const protectCell = (text: string): string =>
  PROTECTED.test(text) || (FORMULA.test(text) && !harmless(text)) ? `'${text}` : text

/** Takes one protecting apostrophe away. An apostrophe in front of anything else belongs to the text. */
export const unprotectCell = (cell: string): string => (PROTECTED.test(cell) ? cell.slice(1) : cell)

/** Several names in one cell. A name that contains a separator goes into double quotes. */
export const joinList = (names: readonly string[]): string =>
  names.map((name) => (/[,;\n"]/.test(name) ? `"${name.replaceAll('"', '""')}"` : name)).join(', ')

/** Splits a list typed as text: `a, b; c`. Also reads what `joinList` writes: `"a, b", c`. */
export function splitList(text: string): string[] {
  // Only quotes around a whole name count; others are part of it, as in `24" screen`.
  const names = text.matchAll(/\s*(?:"((?:[^"]|"")+)"\s*(?=[,;\n]|$)|([^,;\n]*))(?:[,;\n]|$)/g)
  return [...names].map(([, quoted, plain]) => (quoted?.replaceAll('""', '"') ?? plain ?? '').trim()).filter(Boolean)
}
