import { fencedSpan, labelEnd } from './syntax.ts'

/*
 * Formulas inside a line: `$…$`, `$$…$$`, `\(…\)`, `:math[…]` and `:math{source="…"}`. The reader and the writer use
 * the same rules, so what one of them writes as a formula (or as a plain dollar sign) the other one reads as such.
 */

const BACKSLASH = 0x5c
const DOLLAR = 0x24

/** Signs that stand between two variables of a shell or a template (`$HOME/$USER`), hardly ever at the end of a formula. */
const SEPARATOR = /[/:.,;=+&?@#"<([{-]/

/** Whether a single dollar can open a formula: not `5$ and`, not `US$5`, not `$ 5`. */
export const opensFormula = (previous: string, next: string): boolean =>
  next !== '' && next !== '$' && !/\s/.test(next) && !/[A-Za-z0-9]/.test(previous)

/** Whether a single dollar can close a formula: not `$5 and $`, not `$5-$10`, not `$HOME/$USER`. */
export const closesFormula = (previous: string, next: string): boolean =>
  !/\s/.test(previous) && !/[0-9${]/.test(next) && !(/[A-Za-z_(]/.test(next) && SEPARATOR.test(previous))

/** An amount with words behind it (`$5 to 10$`), in which nothing else points to a formula. */
export const isAmount = (source: string): boolean =>
  /^[0-9]/.test(source) && /\s\p{L}{2,}\s/u.test(source) && !/[\\^_={]/.test(source)

/**
 * Position of the dollar that closes the formula opened by the single dollar at `pos`, or -1 if that dollar is plain
 * text. Only the next dollar counts: a formula never reaches across another one, which keeps amounts of money apart.
 */
export function formulaEnd(src: string, pos: number, max: number): number {
  if (!opensFormula(src.charAt(pos - 1), src.charAt(pos + 1))) return -1
  for (let i = pos + 1; i < max; i++) {
    const code = src.charCodeAt(i)
    if (code === BACKSLASH) i++
    else if (code === DOLLAR)
      return closesFormula(src.charAt(i - 1), src.charAt(i + 1)) && !isAmount(src.slice(pos + 1, i)) ? i : -1
  }
  return -1
}

/** Position of the `\)` that closes the formula opened by the `\(` at `pos`, or -1 if those are escaped brackets. */
export function bracketFormulaEnd(src: string, pos: number, max: number): number {
  // `]\(` is how other writers keep `](` from becoming a link.
  if (src.charAt(pos - 1) === ']') return -1
  for (let i = pos + 2; i < max - 1; i++) {
    if (src.charCodeAt(i) !== BACKSLASH) continue
    const next = src.charAt(i + 1)
    if (next === '(') return -1
    if (next === ')') return looksLikeFormula(src.slice(pos + 2, i)) ? i : -1
    i++
  }
  return -1
}

/** Tells `\(x^2\)` and `\(n\)` from prose in escaped brackets, `\(see below\)`. */
const looksLikeFormula = (source: string): boolean =>
  source.trim() !== '' && (/[\\^_={]/.test(source) || !/\p{L}{3}/u.test(source))

/** The source in the label of `:math[…]`: as written, only `\[` and `\]` stand for brackets that have no partner. */
export const readMathLabel = (label: string): string =>
  label.replace(/\\([\s\S])/g, (pair, char: string) => (char === '[' || char === ']' ? char : pair))

/** Whether the brackets in `text` pair up the way the labels of directives count them. */
export const bracketsPair = (text: string): boolean => labelEnd(`[${text}]`, 0, text.length + 2) === text.length + 1

export interface FormulaPlace {
  /** The characters around the formula, '' at the edges. */
  previous: string
  next: string
  /** Inside a label, which ends at the first bracket without a partner. */
  label: boolean
  /** Inside an HTML table cell, where `<` would start a tag. */
  html: boolean
}

/** A formula in the shortest form that reads back as exactly this source at this place. */
export function writeFormula(source: string, place: FormulaPlace): string {
  const oneLine = !source.includes('\n')
  const safe = oneLine && !(place.html && source.includes('<'))
  if (safe && source && place.previous !== '$' && (!place.label || bracketsPair(source))) {
    const single = `${place.previous}$${source}$${place.next}`
    const start = place.previous.length
    if (formulaEnd(single, start, single.length) === start + source.length + 1) return `$${source}$`
    return fencedSpan(source, '$', 2)
  }
  if (safe)
    for (const label of [source, source.replace(/[[\]]/g, '\\$&')])
      if (bracketsPair(label) && readMathLabel(label) === source) return `:math[${label}]`
  return `:math{source="${source.replace(/[&"<>[\]\\\n\t]/g, (char) => `&#${char.charCodeAt(0)};`)}"}`
}
