import { characterAfter, characterBefore, escapeInline, type Piece, type Scope } from './escape.ts'
import { bracketsPair, writeFormula } from './formulas.ts'
import type { MarkdownNames } from './index.ts'
import { type InlineItem, type NodeItem, normaliseNewlines, type Styles } from './model.ts'
import {
  directiveAttributes,
  fencedSpan,
  isUnicodePunctuation,
  isUnicodeWhitespace,
  linkDestination,
} from './syntax.ts'

export interface InlineWriteOptions {
  /** Where the content begins: at the start of a line, where blocks begin, or after something else. */
  lineStart: boolean
  /** The reader takes a `{key=value}` at the start for attributes. */
  attributes: boolean
  /** The content of a list item, where `[x]` at the start would be a check box. */
  listItem?: boolean
  /** Inside square brackets (`:::toggle[…]`, `![…]`), where a bracket without a partner would end the label. */
  label?: boolean
  /** Markup that follows on the same line and is read together with the content. */
  after?: string
  /** Line breaks become `<br>` (headings, table cells, labels). */
  singleLine: boolean
  table: boolean
  htmlCell: boolean
  heading: boolean
  names?: MarkdownNames | undefined
}

type MarkKey = 'link' | 'color' | 'underline' | 'strike' | 'bold' | 'italic' | 'code'
const MARK_ORDER: MarkKey[] = ['link', 'color', 'underline', 'strike', 'bold', 'italic', 'code']

interface Atom {
  kind: 'text' | 'break' | 'node'
  text: string
  node?: NodeItem
  marks: Map<MarkKey, string>
}

interface Delimiter {
  char: '*' | '~'
  open: number
  close: number
  html: [string, string]
}

interface Open {
  key: MarkKey
  value: string
  close: string
  delimiter?: Delimiter
  /** Index of the opener, for code spans that turn into backticks. */
  piece?: number
  /** The label around a link or coloured text. */
  outerScope?: number
}

/** A formula, whose form depends on the characters that end up beside it. */
interface Formula {
  piece: number
  source: string
  label: boolean
}

const DELIMITED: Partial<Record<MarkKey, { md: string; html: [string, string] }>> = {
  bold: { md: '**', html: ['<strong>', '</strong>'] },
  italic: { md: '*', html: ['<em>', '</em>'] },
  strike: { md: '~~', html: ['<del>', '</del>'] },
}

const colourValue = (styles: Styles): string | undefined => {
  const text = typeof styles['textColor'] === 'string' && styles['textColor'] !== 'default' ? styles['textColor'] : ''
  const background =
    typeof styles['backgroundColor'] === 'string' && styles['backgroundColor'] !== 'default'
      ? styles['backgroundColor']
      : ''
  return text || background ? `${text}\u0000${background}` : undefined
}

function marksOf(styles: Styles, href: string | undefined): Map<MarkKey, string> {
  const marks = new Map<MarkKey, string>()
  if (href !== undefined) marks.set('link', href)
  const colour = colourValue(styles)
  if (colour) marks.set('color', colour)
  for (const key of ['underline', 'strike', 'bold', 'italic', 'code'] as const)
    if (styles[key] === true) marks.set(key, '')
  return marks
}

function atomsOf(items: InlineItem[]): Atom[] {
  const atoms: Atom[] = []
  const pushText = (text: string, marks: Map<MarkKey, string>) => {
    const lines = normaliseNewlines(text).split('\n')
    lines.forEach((line, index) => {
      if (index > 0) atoms.push({ kind: 'break', text: '', marks })
      if (line) atoms.push({ kind: 'text', text: line, marks })
    })
  }
  for (const item of items) {
    if (item.type === 'text') pushText(item.text, marksOf(item.styles, undefined))
    else if (item.type === 'link') for (const part of item.content) pushText(part.text, marksOf(part.styles, item.href))
    else atoms.push({ kind: 'node', text: '', node: item, marks: new Map() })
  }
  return atoms
}

const sameMarks = (a: Map<MarkKey, string>, b: Map<MarkKey, string>): boolean => {
  if (a.size !== b.size) return false
  for (const [key, value] of a) if (b.get(key) !== value) return false
  return true
}

/** Inline content as Markdown. Returns '' for empty content; callers decide whether they need a placeholder. */
export function writeInline(items: InlineItem[], options: InlineWriteOptions): string {
  const atoms = atomsOf(items)
  if (atoms.length === 0) return ''
  // Content made only of line breaks has no text to hang `\` breaks on: one `<br>` more than there are breaks.
  if (atoms.every((atom) => atom.kind === 'break' && atom.marks.size === 0)) return '<br>'.repeat(atoms.length + 1)
  return new InlineWriter(atoms, options).write()
}

class InlineWriter {
  private readonly pieces: Piece[] = []
  private readonly delimiters: Delimiter[] = []
  private readonly formulas: Formula[] = []
  private readonly stack: Open[] = []
  private readonly runEnds: Map<MarkKey, number>[]
  private readonly scopes: Scope[]
  private scope = 0
  private lineStart = true
  private readonly inLabel: boolean
  private readonly atoms: Atom[]
  private readonly options: InlineWriteOptions

  constructor(atoms: Atom[], options: InlineWriteOptions) {
    this.atoms = atoms
    this.options = options
    this.inLabel = options.label === true
    this.scopes = [this.inLabel ? 'label' : 'line']
    this.runEnds = atoms.map(() => new Map())
    for (let i = atoms.length - 1; i >= 0; i--) {
      for (const [key, value] of atoms[i]!.marks) {
        const next = atoms[i + 1]
        this.runEnds[i]!.set(key, next?.marks.get(key) === value ? this.runEnds[i + 1]!.get(key)! : i)
      }
    }
  }

  write(): string {
    for (let i = 0; i < this.atoms.length; i++) {
      const atom = this.atoms[i]!
      this.syncMarks(atom, i)
      i = this.emitAtom(atom, i)
    }
    this.closeTo(0)
    const { lineStart, attributes, listItem = false, table, heading, after = '' } = this.options
    this.emit(after)
    this.writeFormulas()
    this.fixDelimiters()
    const written = escapeInline(this.pieces, { lineStart, attributes, listItem, table, heading, scopes: this.scopes })
    return written.slice(0, written.length - after.length)
  }

  private emit(value: string, text = false): number {
    this.pieces.push({ value, text, scope: this.scope })
    if (value) this.lineStart = value.endsWith('\n')
    return this.pieces.length - 1
  }

  /** Text from here on stands in a label of its own. Returns the label around it, for `closeLabel`. */
  private openLabel(kind: Scope): number {
    const outer = this.scope
    this.scope = this.scopes.push(kind) - 1
    return outer
  }

  private syncMarks(atom: Atom, index: number): void {
    let keep = 0
    while (keep < this.stack.length && atom.marks.get(this.stack[keep]!.key) === this.stack[keep]!.value) keep++
    const opening = [...atom.marks.keys()].filter((key) => !this.stack.slice(0, keep).some((open) => open.key === key))
    // A code span takes no other markup: close it before anything opens inside.
    const code = this.stack.findIndex((open) => open.key === 'code')
    if (opening.length && code >= 0 && code < keep) keep = code
    this.closeTo(keep)
    const toOpen = [...atom.marks.keys()].filter((key) => !this.stack.some((open) => open.key === key))
    toOpen.sort((a, b) => {
      if (a === 'code') return 1
      if (b === 'code') return -1
      const length = this.runEnds[index]!.get(b)! - this.runEnds[index]!.get(a)!
      return length || MARK_ORDER.indexOf(a) - MARK_ORDER.indexOf(b)
    })
    for (const key of toOpen) this.open(key, atom.marks.get(key)!)
  }

  private closeTo(depth: number): void {
    while (this.stack.length > depth) {
      const open = this.stack.pop()!
      if (open.outerScope !== undefined) this.scope = open.outerScope
      const index = this.emit(open.close)
      if (open.delimiter) open.delimiter.close = index
    }
  }

  private open(key: MarkKey, value: string): void {
    if (key === 'link') {
      this.emit('[')
      this.stack.push({ key, value, close: `](${linkDestination(value)})`, outerScope: this.openLabel('link') })
      return
    }
    if (key === 'color') {
      const [text, background] = value.split('\u0000')
      this.emit(':color[')
      const close = `]${directiveAttributes({ text, background })}`
      this.stack.push({ key, value, close, outerScope: this.openLabel('label') })
      return
    }
    if (key === 'underline') {
      this.emit('<u>')
      this.stack.push({ key, value, close: '</u>' })
      return
    }
    if (key === 'code') {
      const piece = this.emit('<code>')
      this.stack.push({ key, value, close: '</code>', piece })
      return
    }
    const syntax = DELIMITED[key]!
    const delimiter: Delimiter = {
      char: syntax.md.charAt(0) as '*' | '~',
      open: -1,
      close: -1,
      html: syntax.html,
    }
    delimiter.open = this.emit(syntax.md)
    this.delimiters.push(delimiter)
    this.stack.push({ key, value, close: syntax.md, delimiter })
  }

  /** Emits one atom and returns the index of the last atom used (a code span may take several). */
  private emitAtom(atom: Atom, index: number): number {
    if (atom.kind === 'node') {
      this.node(atom.node!)
      return index
    }
    if (atom.kind === 'break') {
      const next = this.atoms[index + 1]
      const newline = !this.options.singleLine && atom.marks.size === 0 && next !== undefined && next.kind !== 'break'
      this.emit(newline ? '\\\n' : '<br>')
      return index
    }
    const top = this.stack.at(-1)
    if (top?.key === 'code' && top.piece === this.pieces.length - 1) return this.codeSpan(index)
    this.text(atom.text, index)
    return index
  }

  /** Writes a code span with backticks when possible; otherwise the open `<code>` tag stays and text is escaped. */
  private codeSpan(index: number): number {
    const atom = this.atoms[index]!
    let end = index
    while (end + 1 < this.atoms.length && sameMarks(this.atoms[end + 1]!.marks, atom.marks)) end++
    const run = this.atoms.slice(index, end + 1)
    const source = run.map((a) => a.text).join('')
    const previous = this.previousChar(this.pieces.length - 2)
    const backticks =
      run.every((a) => a.kind === 'text') &&
      !(this.options.table && source.includes('|')) &&
      !(this.options.htmlCell && source.includes('<')) &&
      // Directive labels count brackets without knowing code spans.
      (!this.bracketSensitive() || bracketsPair(source)) &&
      // `[` of a link and `]:` in its code would be read as the definition of an address.
      !(source.includes(']:') && this.stack.some((open) => open.key === 'link')) &&
      previous !== '`' &&
      previous !== '\\'
    if (!backticks) {
      this.text(atom.text, index)
      return index
    }
    // Replace the `<code>` opener with a backtick span.
    this.stack.pop()
    this.pieces[this.pieces.length - 1]!.value = ''
    this.emit(fencedSpan(source, '`', 1))
    return end
  }

  private text(text: string, index: number): void {
    const next = this.atoms[index + 1]
    const lineEnd =
      next === undefined ||
      (next.kind === 'break' &&
        !this.options.singleLine &&
        next.marks.size === 0 &&
        this.atoms[index + 2] !== undefined &&
        this.atoms[index + 2]!.kind !== 'break')
    this.emitText(text, lineEnd)
  }

  /** Text; spaces at the edges of a line, which Markdown drops, become entities. */
  private emitText(text: string, lineEnd: boolean): void {
    const start = this.lineStart ? leadingWhitespace(text) : 0
    const end = lineEnd ? trailingWhitespace(text, start) : text.length
    this.emitEntities(text.slice(0, start))
    const middle = text.slice(start, end)
    if (this.options.htmlCell)
      middle.split('<').forEach((part, index) => {
        if (index > 0) this.emit('&lt;')
        if (part) this.emit(part, true)
      })
    else if (middle) this.emit(middle, true)
    this.emitEntities(text.slice(end))
  }

  private emitEntities(spaces: string): void {
    if (spaces) this.emit(Array.from(spaces, (space) => `&#${space.codePointAt(0)};`).join(''))
  }

  /** A label that holds only this text. */
  private label(text: string, kind: Scope): void {
    const outer = this.openLabel(kind)
    this.lineStart = true
    this.emitText(text.replace(/\n/g, ' '), true)
    this.scope = outer
  }

  private node(node: NodeItem): void {
    const props = node.props
    switch (node.type) {
      case 'pageMention': {
        const pageId = props['pageId'] ?? ''
        this.emit('[')
        this.label(normaliseNewlines(this.options.names?.page?.(pageId)?.title ?? pageId), 'link')
        this.emit(`](${linkDestination(`page:${pageId}${props['blockId'] ? `#${props['blockId']}` : ''}`)})`)
        return
      }
      case 'userMention': {
        const userId = props['userId'] ?? ''
        this.emit('@[')
        this.label(normaliseNewlines(this.options.names?.user?.(userId) ?? userId), 'link')
        this.emit(`](${linkDestination(`user:${userId}`)})`)
        return
      }
      case 'dateMention':
        this.emit(':date[')
        this.label(normaliseNewlines(props['date'] ?? ''), 'label')
        this.emit(`]${directiveAttributes({ end: props['end'] })}`)
        return
      case 'inlineMath': {
        // A colon stands for the formula until its form is known: a formula never begins right after another's dollar.
        const piece = this.emit(':')
        this.formulas.push({
          piece,
          source: normaliseNewlines(props['source'] ?? ''),
          label: this.bracketSensitive(),
        })
      }
    }
  }

  private writeFormulas(): void {
    const { table, htmlCell } = this.options
    for (const { piece, source, label } of this.formulas) {
      const written = writeFormula(source, {
        previous: this.previousChar(piece - 1),
        next: this.nextChar(piece + 1),
        label,
        html: htmlCell,
      })
      // A pipe in a table row is escaped for the row, which takes this backslash away again before it reads the cell.
      this.pieces[piece]!.value = table && !htmlCell ? written.replace(/\|/g, '\\|') : written
    }
  }

  private bracketSensitive(): boolean {
    return this.inLabel || this.stack.some((open) => open.key === 'color')
  }

  private previousChar(index: number): string {
    for (let i = index; i >= 0; i--) {
      const { value } = this.pieces[i]!
      if (value) return characterBefore(value, value.length)
    }
    return ''
  }

  private nextChar(index: number): string {
    for (let i = index; i < this.pieces.length; i++) {
      const { value, text } = this.pieces[i]!
      // Text gets a backslash before a sign that would run into the mark.
      if (value) return text && /^[*~]/.test(value) ? '\\' : characterAfter(value, 0)
    }
    return ''
  }

  /**
   * `**`, `*` and `~~` only work where CommonMark's flanking rules allow them. Where they would not, the mark is
   * written as an HTML tag instead, which works everywhere. Replacing a delimiter by a tag keeps its neighbours valid,
   * because both are punctuation.
   */
  private fixDelimiters(): void {
    for (const delimiter of this.delimiters) {
      const openPrev = this.previousChar(delimiter.open - 1)
      const openNext = this.nextChar(delimiter.open + 1)
      const closePrev = this.previousChar(delimiter.close - 1)
      const closeNext = this.nextChar(delimiter.close + 1)
      const c = delimiter.char
      const opens = leftFlanking(openPrev, openNext) && openPrev !== c && openNext !== c && openPrev !== '\\'
      const closes = rightFlanking(closePrev, closeNext) && closePrev !== c && closeNext !== c
      if (opens && closes && delimiter.close > delimiter.open + 1) continue
      this.pieces[delimiter.open]!.value = delimiter.html[0]
      this.pieces[delimiter.close]!.value = delimiter.html[1]
    }
  }
}

/**
 * Everything that readers of Markdown cut off at the edges of a line or cell, such as a non-breaking space. A vertical
 * tab cannot be written as `&#11;`: Markdown does not allow it.
 */
const isCutOff = (ch: string): boolean => ch.trim() === '' && ch !== '\v'

function leadingWhitespace(text: string): number {
  let i = 0
  while (i < text.length && isCutOff(text.charAt(i))) i++
  return i
}

function trailingWhitespace(text: string, from: number): number {
  let i = text.length
  while (i > from && isCutOff(text.charAt(i - 1))) i--
  return i
}

function leftFlanking(prev: string, next: string): boolean {
  if (isUnicodeWhitespace(next)) return false
  return !isUnicodePunctuation(next) || isUnicodeWhitespace(prev) || isUnicodePunctuation(prev)
}

function rightFlanking(prev: string, next: string): boolean {
  if (isUnicodeWhitespace(prev)) return false
  return !isUnicodePunctuation(prev) || isUnicodeWhitespace(next) || isUnicodePunctuation(next)
}
