import { closesFormula, isAmount, opensFormula } from './formulas.ts'
import { isUnicodePunctuation } from './syntax.ts'

/*
 * Escapes the text in a written line. Every character is looked at together with everything written around it, so a
 * backslash only goes where the reader would otherwise find markup. Text full of needless backslashes is harder to
 * search, to copy and to replace.
 */

/** A part of the written content: markup is final, text still gets its escapes. */
export interface Piece {
  value: string
  text: boolean
  /** Where the piece stands, as an index into `EscapeOptions.scopes`. */
  scope: number
}

/** The line itself, a label in square brackets, or the text of a link, where addresses are no links of their own. */
export type Scope = 'line' | 'label' | 'link'

export interface EscapeOptions {
  /** The content starts a line of Markdown, where `#`, `-` or `1.` begin a block. Lines after a break always do. */
  lineStart: boolean
  /** A `{key=value}` at the very start would be read as attributes. */
  attributes: boolean
  /** The text of a list item, where `[ ]` and `[x]` would be a check box. */
  listItem: boolean
  /** Inside a row of a Markdown table, where `|` separates cells. */
  table: boolean
  /** Inside a heading, where a trailing `#` sequence would be dropped. */
  heading: boolean
  /** The whole content comes first, then everything in square brackets within it. */
  scopes: readonly Scope[]
}

/** What a character of the written content belongs to; 0 is any other markup. */
const TEXT = 1
/** A `*`, `**` or `~~` of a mark. */
const DELIMITER = 2
/** The first dollar of a formula. */
const FORMULA = 3

const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/
/** Anything but a space before the `@` can begin a mail address for the reader, even `!@`. */
const EMAIL_LOCAL = /[^\s<>()[\]\\]/u
const ENTITY = /^&(?:#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});/i
/** The label may hold any space but the ordinary one. */
const FOOTNOTE = /^\[\^[^\] ]*\]:/
/** Exactly the characters markdown-it takes for spaces; `\s` has a few more. */
const SPACE = /[\t-\r    -   　]/
/** Signs that an address takes in together with what follows up to their partner, or that keep a `]` from counting. */
const PAIRED = /["'()[\]{}`]/
const SPECIAL = /[\\`[\]|<:!^@&{]/g

export function escapeInline(pieces: readonly Piece[], options: EscapeOptions): string {
  return new Escaper(pieces, options).run()
}

class Escaper {
  private readonly pieces: readonly Piece[]
  private readonly options: EscapeOptions
  private readonly src: string
  private readonly kinds: Uint8Array
  /** Positions that get a backslash. */
  private readonly escaped = new Set<number>()
  /** Links whose text has no paired signs: an address in it ends before the bracket, so it stays the link's text. */
  private readonly plainLinks = new Set<number>()
  private readonly mailto: boolean
  private readonly firstOpeningAngle: number
  private readonly lastClosingAngle: number

  constructor(pieces: readonly Piece[], options: EscapeOptions) {
    this.pieces = pieces
    this.options = options
    this.src = pieces.map((piece) => piece.value).join('')
    this.kinds = new Uint8Array(this.src.length)
    this.mailto = this.src.includes('@') && /mailto:/i.test(this.src)
    this.firstOpeningAngle = this.src.indexOf('<')
    this.lastClosingAngle = this.src.lastIndexOf('>')
    options.scopes.forEach((scope, index) => {
      if (scope === 'link') this.plainLinks.add(index)
    })
    let start = 0
    for (const { value, text, scope } of pieces) {
      if (PAIRED.test(value)) this.plainLinks.delete(scope)
      if (text) this.kinds.fill(TEXT, start, start + value.length)
      else if (/^(?:\*+|~+)$/.test(value)) this.kinds.fill(DELIMITER, start, start + value.length)
      else if (value.startsWith('$')) this.kinds[start] = FORMULA
      start += value.length
    }
  }

  run(): string {
    const open = this.openLabels()
    let start = 0
    for (const { value, text, scope } of this.pieces) {
      if (text)
        for (const match of value.matchAll(SPECIAL))
          if (this.isMarkup(match[0], start + match.index, scope, open)) this.escaped.add(start + match.index)
      start += value.length
    }
    this.lineStarts()
    if (this.options.heading) this.closingHashes()
    for (const marker of ['*', '_', '~']) if (this.src.includes(marker)) this.marks(marker)
    if (this.src.includes('$')) this.dollars()
    return this.written()
  }

  private written(): string {
    if (!this.escaped.size) return this.src
    let out = ''
    let from = 0
    for (const pos of [...this.escaped].sort((a, b) => a - b)) {
      out += `${this.src.slice(from, pos)}\\`
      from = pos
    }
    return out + this.src.slice(from)
  }

  /**
   * Labels whose text has a bracket without a partner, or one that would start a link. All brackets of their text are
   * escaped; in other labels the brackets pair up and can stay.
   */
  private openLabels(): Set<number> {
    const open = new Set<number>()
    const depths = this.options.scopes.map(() => 0)
    let start = 0
    for (const { value, text, scope } of this.pieces) {
      if (text && this.options.scopes[scope] !== 'line')
        for (const match of value.matchAll(/[[\]]/g)) {
          depths[scope]! += match[0] === '[' ? 1 : -1
          if (depths[scope]! < 0 || this.src.startsWith('](', start + match.index)) open.add(scope)
        }
      start += value.length
    }
    depths.forEach((depth, scope) => {
      if (depth !== 0) open.add(scope)
    })
    return open
  }

  private isMarkup(char: string, pos: number, scope: number, open: ReadonlySet<number>): boolean {
    const { src } = this
    const next = src.charAt(pos + 1)
    switch (char) {
      case '\\':
        // At the end of a label its closing bracket follows.
        return next === '' ? this.options.scopes[0] !== 'line' : next === '\n' || ASCII_PUNCTUATION.test(next)
      case '`':
        return true
      case '[':
        return open.has(scope)
      case ']':
        return open.has(scope) || next === '('
      case '|':
        return this.options.table
      case '<':
        // A tag or address needs a `>` after it, except for a block of HTML at the start of a line.
        return (
          (/[A-Za-z/!?]/.test(next) && (this.lastClosingAngle > pos || this.startsLine(pos))) || this.opensAddress(pos)
        )
      case ':':
        return (
          /^:(?:color|date|math)[[{]/.test(src.slice(pos, pos + 7)) ||
          (!this.plainLinks.has(scope) &&
            next === '/' &&
            src.charAt(pos + 2) === '/' &&
            /(?:https?|ftp)$/i.test(src.slice(Math.max(0, pos - 5), pos)))
        )
      case '!':
      case '^':
        // `![` starts an image and `^[` a footnote.
        return next === '['
      case '@':
        if (next === '' || /\s/.test(next) || !EMAIL_LOCAL.test(src.charAt(pos - 1))) return false
        return this.inAngleBrackets(pos) || (this.options.scopes[scope] !== 'link' && this.isAddress(pos))
      case '&':
        return ENTITY.test(src.slice(pos, pos + 34))
      default:
        // `{`, which is left.
        return pos === 0
          ? this.options.attributes && /^\{\s*(?:align|text|background)=/.test(src)
          : this.kinds[pos - 1] !== TEXT && src.charAt(pos - 1) === ']'
    }
  }

  /** A mail address without angle brackets has a dot in its domain or stands after `mailto:`. */
  private isAddress(pos: number): boolean {
    return this.mailto || /^@(?:\[|[^\s@]*\.[^\s.])/.test(this.src.slice(pos))
  }

  /** `<` before an address within a formula or code, where the `@` cannot be escaped. */
  private opensAddress(pos: number): boolean {
    if (this.lastClosingAngle < pos || !this.src.includes('@', pos)) return false
    const address = /^<[\w.!#$%&'*+/=?^`{|}~-]+@/.exec(this.src.slice(pos))
    return address !== null && this.kinds[pos + address[0].length - 1] !== TEXT
  }

  private inAngleBrackets(pos: number): boolean {
    return this.firstOpeningAngle >= 0 && this.firstOpeningAngle < pos && this.lastClosingAngle > pos
  }

  private startsLine(pos: number): boolean {
    return pos === 0 ? this.options.lineStart : this.src.charAt(pos - 1) === '\n'
  }

  /** Everything that would begin a block, a list, a table or a definition at the start of a line. */
  private lineStarts(): void {
    let start = this.options.lineStart ? 0 : this.src.indexOf('\n') + 1
    if (start === 0 && !this.options.lineStart) return
    for (;;) {
      const end = this.src.indexOf('\n', start)
      const line = this.src.slice(start, end < 0 ? undefined : end)
      if (this.kinds[start] === TEXT) this.lineStart(line, start)
      // The bracket is a link's and stays. One within its text ends the label of a footnote even when escaped.
      else if (FOOTNOTE.test(line) && this.kinds[start + 1] === TEXT) this.escaped.add(start + 1)
      if (end < 0) return
      start = end + 1
    }
  }

  private lineStart(line: string, start: number): void {
    const number = /^[0-9]{1,9}(?=[.)](?:[ \t]|$))/.exec(line)
    if (number) this.escaped.add(start + number[0].length)
    else if (/^(?:([_*])[ \t]*(?:\1[ \t]*){2,}$|~{3}|\*(?:[ \t]|$))/.test(line)) {
      // The whole run: what is left of `***` after one escape could close a mark further up.
      for (let i = 0; line.charAt(i) === line.charAt(0); i++)
        if (this.kinds[start + i] === TEXT) this.escaped.add(start + i)
    } else if (
      /^(?:#{1,6}(?:[ \t]|$)|>|[-+](?:[ \t]|$)|::|=+[ \t]*$|[-:|][-:|\s]*$)/.test(line) ||
      (line.startsWith('[') && this.startsDefinition(line, start))
    )
      this.escaped.add(start)
  }

  /** `[x]` of a check box, `[!note]` of an alert and `[name]:` of a link or footnote. */
  private startsDefinition(line: string, start: number): boolean {
    const { src } = this
    // The label of a footnote ends at the first bracket, and it can begin within a paragraph.
    if (FOOTNOTE.test(line)) return true
    if (start > 0) return false
    if ((this.options.listItem && /^\[[ xX]\](?:[ \t]|$)/.test(src)) || src.startsWith('[!')) return true
    // The label of a link ends at the first bracket without a backslash, whether that is ours or part of a formula.
    for (let pos = 1; pos < src.length; pos++) {
      if (this.escaped.has(pos)) continue
      const char = src.charAt(pos)
      if (char === '\\') pos++
      else if (char === ']') return src.charAt(pos + 1) === ':'
    }
    return false
  }

  /** `#` at the end of a heading closes it, if a space or nothing is before it. */
  private closingHashes(): void {
    let start = this.src.length
    while (start > 0 && this.src.charAt(start - 1) === '#') start--
    if (this.kinds[start] === TEXT && (start === 0 || /[ \t]/.test(this.src.charAt(start - 1)))) this.escaped.add(start)
  }

  /**
   * `*`, `_` and `~~` in the text, where one of them could open and a later one close a mark. `5 * 3`, `snake_case`
   * and a single `*` stay as they are.
   */
  private marks(marker: string): void {
    const runs: { start: number; end: number; opens: boolean; closes: boolean }[] = []
    for (let start = this.src.indexOf(marker); start >= 0; start = this.src.indexOf(marker, start)) {
      let end = start
      let text = false
      let delimiter = false
      for (; this.src.charAt(end) === marker; end++) {
        if (this.kinds[end] === TEXT) text = true
        else if (this.kinds[end] === DELIMITER) delimiter = true
      }
      if (delimiter) {
        if (text) this.escapeRun(start, end)
        runs.push({ start: end, end, opens: true, closes: true })
      } else if (text && (marker !== '~' || end - start > 1))
        runs.push({ start, end, ...this.flanks(marker, start, end) })
      start = end
    }
    const lastCloser = runs.findLastIndex((run) => run.closes)
    const firstOpener = runs.findIndex((run) => run.opens)
    runs.forEach((run, index) => {
      if ((run.opens && index < lastCloser) || (run.closes && firstOpener >= 0 && index > firstOpener))
        this.escapeRun(run.start, run.end)
    })
  }

  private escapeRun(start: number, end: number): void {
    for (let i = start; i < end; i++) if (this.kinds[i] === TEXT) this.escaped.add(i)
  }

  /** CommonMark's rules for where a run of delimiters can open and close. */
  private flanks(marker: string, start: number, end: number): { opens: boolean; closes: boolean } {
    const before = characterBefore(this.src, start)
    const after = characterAfter(this.src, end)
    const spaceBefore = before === '' || SPACE.test(before)
    const spaceAfter = after === '' || SPACE.test(after)
    const left = !spaceAfter && (!isUnicodePunctuation(after) || spaceBefore || isUnicodePunctuation(before))
    const right = !spaceBefore && (!isUnicodePunctuation(before) || spaceAfter || isUnicodePunctuation(after))
    if (marker !== '_') return { opens: left, closes: right }
    return {
      opens: left && (!right || isUnicodePunctuation(before)),
      closes: right && (!left || isUnicodePunctuation(after)),
    }
  }

  /**
   * Dollars that would open a formula. From the end to the start, because escaping one of them lets an earlier one
   * reach the next: in `$a $b$c$` the first dollar only opens a formula once the second is escaped.
   */
  private dollars(): void {
    const { src } = this
    /** The dollar further right that would close a formula opened here, or -1. */
    let closer = -1
    for (let pos = src.lastIndexOf('$'); pos >= 0; pos = pos > 0 ? src.lastIndexOf('$', pos - 1) : -1) {
      const previous = src.charAt(pos - 1)
      const next = this.escaped.has(pos + 1) ? '\\' : src.charAt(pos + 1)
      const text = this.kinds[pos] === TEXT
      if (
        text &&
        (previous === '$' ||
          src.charAt(pos + 1) === '$' ||
          (closer > 0 && opensFormula(previous, next) && !this.isPlainAmount(pos, closer)))
      ) {
        this.escaped.add(pos)
        continue
      }
      // The reader stops at a dollar in the text and at a formula; one inside a code span or an address may be skipped.
      if (closesFormula(previous, next)) closer = pos
      else if (text || this.kinds[pos] === FORMULA) closer = -1
    }
  }

  /** Whether the reader takes the text between two dollars for an amount; it sees the escapes in it as well. */
  private isPlainAmount(opener: number, closer: number): boolean {
    for (let i = opener + 1; i < closer; i++) if (this.escaped.has(i)) return false
    return isAmount(this.src.slice(opener + 1, closer))
  }
}

/** Whole characters: half an emoji is neither a letter nor a sign, and the reader of Markdown sees whole ones. */
export function characterBefore(text: string, pos: number): string {
  const pair = pos > 1 ? text.slice(pos - 2, pos) : ''
  return pair.length === 2 && pair.codePointAt(0)! > 0xffff ? pair : text.charAt(pos - 1)
}

export function characterAfter(text: string, pos: number): string {
  const code = text.codePointAt(pos)
  return code === undefined ? '' : String.fromCodePoint(code)
}
