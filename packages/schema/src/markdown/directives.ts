import type { MarkdownIt, StateBlock, StateInline } from 'markdown-it'
import { bracketFormulaEnd, formulaEnd, readMathLabel } from './formulas.ts'
import { labelEnd } from './syntax.ts'

/*
 * markdown-it rules for our syntax extensions: container directives (`:::name[label]{attrs}` … `:::`), leaf
 * directives (`::name[label]{attrs}`), text directives (`:color[…]{…}`, `:date[…]`, `:math[…]`) and math (see
 * `formulas.ts` for the forms inside a line; `$$` fences or `\[` and `\]` on lines of their own as blocks). The syntax
 * follows the generic directives proposal that remark-directive implements, so other tools read the same files.
 */

const COLON = 0x3a
const DOLLAR = 0x24
const BACKSLASH = 0x5c
const TEXT_DIRECTIVES = new Set(['color', 'date', 'math'])

/** Attribute values decode character references only; a backslash is a plain character there. */
const entities =
  (md: MarkdownIt) =>
  (value: string): string =>
    md.utils.unescapeAll(value.replace(/\\/g, '\\\\'))

interface Head {
  name: string
  label: string | undefined
  attrs: Record<string, string>
}

/**
 * Reads the `name[label]{attrs}` at `pos` that fills the line up to `max`. The label normally ends where its brackets
 * pair up. If the line does not fit then, as in `:::toggle[Interval $[0, 1)$]`, formulas, code and links are skipped.
 */
function readHead(state: StateBlock, pos: number, max: number): Head | undefined {
  const { src, md } = state
  const name = /^[A-Za-z][A-Za-z0-9_-]*/.exec(src.slice(pos, Math.min(max, pos + 100)))?.[0]
  if (!name) return undefined
  const after = pos + name.length
  if (src.charCodeAt(after) !== 0x5b) return readRest(state, { name, label: undefined }, after, max)
  const plain = labelEnd(src, after, max)
  const head = plain < 0 ? undefined : readRest(state, { name, label: src.slice(after + 1, plain) }, plain + 1, max)
  if (head) return head
  const line = src.slice(after, max)
  const end = md.helpers.parseLinkLabel(new md.inline.State(line, md, state.env, []), 0, false)
  return end < 0 ? undefined : readRest(state, { name, label: line.slice(1, end) }, after + end + 1, max)
}

/** The attributes of a directive, after which the line must end. */
function readRest(state: StateBlock, head: Omit<Head, 'attrs'>, pos: number, max: number): Head | undefined {
  let attrs: Record<string, string> = {}
  let end = pos
  if (state.src.charCodeAt(pos) === 0x7b) {
    const parsed = readAttrs(state.src, pos, max, entities(state.md))
    if (!parsed) return undefined
    attrs = parsed.attrs
    end = parsed.end
  }
  return state.skipSpaces(end) < max ? undefined : { ...head, attrs }
}

function readAttrs(
  src: string,
  start: number,
  max: number,
  decode: (s: string) => string,
): { attrs: Record<string, string>; end: number } | undefined {
  const attrs: Record<string, string> = {}
  let i = start + 1
  const pattern =
    /\s*(?:([A-Za-z_:][A-Za-z0-9_.:-]*)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`}]+)))?|#([^\s#.}]+)|\.([^\s#.}]+))/y
  while (i < max) {
    while (i < max && /\s/.test(src.charAt(i))) i++
    if (src.charCodeAt(i) === 0x7d) return { attrs, end: i + 1 }
    pattern.lastIndex = i
    const match = pattern.exec(src)
    if (!match || match[0].length === 0 || pattern.lastIndex > max) return undefined
    if (match[1]) attrs[match[1]] = decode(match[2] ?? match[3] ?? match[4] ?? '')
    else if (match[5]) attrs['id'] = match[5]
    else if (match[6]) attrs['class'] = attrs['class'] ? `${attrs['class']} ${match[6]}` : match[6]
    i = pattern.lastIndex
  }
  return undefined
}

function containerRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  let pos = state.bMarks[startLine]! + state.tShift[startLine]!
  const max = state.eMarks[startLine]!
  if (state.sCount[startLine]! - state.blkIndent >= 4 || state.src.charCodeAt(pos) !== COLON) return false
  const fenceStart = pos
  pos = state.skipChars(pos, COLON)
  const length = pos - fenceStart
  if (length < 3) return false
  const head = readHead(state, pos, max)
  if (!head) return false
  if (silent) return true
  let nextLine = startLine
  let closed = false
  for (;;) {
    nextLine++
    if (nextLine >= endLine) break
    const lineStart = state.bMarks[nextLine]! + state.tShift[nextLine]!
    const lineEnd = state.eMarks[nextLine]!
    if (lineStart < lineEnd && state.sCount[nextLine]! < state.blkIndent) break
    if (state.src.charCodeAt(lineStart) !== COLON || state.sCount[nextLine]! - state.blkIndent >= 4) continue
    const after = state.skipChars(lineStart, COLON)
    if (after - lineStart < length || state.skipSpaces(after) < lineEnd) continue
    closed = true
    break
  }
  const oldParent = state.parentType
  const oldLineMax = state.lineMax
  state.parentType = 'container' as never
  state.lineMax = nextLine
  const open = state.push('container_directive_open', 'div', 1)
  open.info = head.name
  open.meta = { attrs: head.attrs }
  open.map = [startLine, nextLine]
  if (head.label !== undefined) {
    const label = state.push('inline', '', 0)
    label.content = head.label
    label.map = [startLine, startLine + 1]
    label.children = []
    label.meta = { directiveLabel: true }
  }
  state.md.block.tokenize(state, startLine + 1, nextLine)
  state.push('container_directive_close', 'div', -1)
  state.parentType = oldParent
  state.lineMax = oldLineMax
  state.line = nextLine + (closed ? 1 : 0)
  return true
}

function leafRule(state: StateBlock, startLine: number, _endLine: number, silent: boolean): boolean {
  const start = state.bMarks[startLine]! + state.tShift[startLine]!
  const max = state.eMarks[startLine]!
  if (state.sCount[startLine]! - state.blkIndent >= 4) return false
  if (state.src.charCodeAt(start) !== COLON || state.src.charCodeAt(start + 1) !== COLON) return false
  if (state.src.charCodeAt(start + 2) === COLON) return false
  const head = readHead(state, start + 2, max)
  if (!head) return false
  if (silent) return true
  const token = state.push('leaf_directive', '', 0)
  token.info = head.name
  token.meta = { attrs: head.attrs, source: state.src.slice(start, max) }
  token.map = [startLine, startLine + 1]
  token.content = head.label ?? ''
  token.children = []
  if (head.label !== undefined) state.md.inline.parse(head.label, state.md, state.env, token.children)
  state.line = startLine + 1
  return true
}

function mathBlockRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const start = state.bMarks[startLine]! + state.tShift[startLine]!
  const max = state.eMarks[startLine]!
  if (state.sCount[startLine]! - state.blkIndent >= 4 || state.src.charCodeAt(start) !== DOLLAR) return false
  const after = state.skipChars(start, DOLLAR)
  const length = after - start
  if (length < 2 || state.skipSpaces(after) < max) return false
  if (silent) return true
  let nextLine = startLine
  let closed = false
  for (;;) {
    nextLine++
    if (nextLine >= endLine) break
    const lineStart = state.bMarks[nextLine]! + state.tShift[nextLine]!
    const lineEnd = state.eMarks[nextLine]!
    if (lineStart < lineEnd && state.sCount[nextLine]! < state.blkIndent) break
    if (state.src.charCodeAt(lineStart) !== DOLLAR || state.sCount[nextLine]! - state.blkIndent >= 4) continue
    const end = state.skipChars(lineStart, DOLLAR)
    if (end - lineStart < length || state.skipSpaces(end) < lineEnd) continue
    closed = true
    break
  }
  const token = state.push('math_block', 'math', 0)
  token.content = state.getLines(startLine + 1, nextLine, state.sCount[startLine]!, true)
  token.map = [startLine, nextLine]
  state.line = nextLine + (closed ? 1 : 0)
  return true
}

/** `\[` and `\]`, each alone on a line, around a formula without blank lines. */
function bracketBlockRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const lineAt = (line: number) =>
    state.src.slice(state.bMarks[line]! + state.tShift[line]!, state.eMarks[line]!).trim()
  if (state.src.charCodeAt(state.bMarks[startLine]! + state.tShift[startLine]!) !== BACKSLASH) return false
  if (state.sCount[startLine]! - state.blkIndent >= 4 || lineAt(startLine) !== '\\[') return false
  let last = startLine + 1
  for (; ; last++) {
    if (last >= endLine || state.isEmpty(last) || state.sCount[last]! < state.blkIndent) return false
    const line = lineAt(last)
    if (line === '\\]') break
    if (line === '\\[') return false
  }
  if (last === startLine + 1) return false
  if (silent) return true
  const token = state.push('math_block', 'math', 0)
  token.content = state.getLines(startLine + 1, last, state.sCount[startLine]!, true)
  token.map = [startLine, last]
  state.line = last + 1
  return true
}

/**
 * Start positions of every run of dollars in the source, by run length, computed once per inline state. A closing run
 * is then found by binary search; scanning for it from every opener was quadratic for openers that never close
 * (markdown-it keeps a similar table for backticks).
 */
const dollarRunsCache = new WeakMap<StateInline, Map<number, number[]>>()

function dollarRuns(state: StateInline): Map<number, number[]> {
  let runs = dollarRunsCache.get(state)
  if (runs) return runs
  runs = new Map()
  const src = state.src
  let start = src.indexOf('$')
  while (start >= 0) {
    let end = start
    while (end < src.length && src.charCodeAt(end) === DOLLAR) end++
    const list = runs.get(end - start)
    if (list) list.push(start)
    else runs.set(end - start, [start])
    start = src.indexOf('$', end)
  }
  dollarRunsCache.set(state, runs)
  return runs
}

/** First run of exactly `length` dollars that starts at or after `from` and ends before `max`, or -1. */
function closingRun(state: StateInline, length: number, from: number, max: number): number {
  const starts = dollarRuns(state).get(length)
  if (!starts) return -1
  let low = 0
  let high = starts.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (starts[middle]! < from) low = middle + 1
    else high = middle
  }
  const found = starts[low]
  return found !== undefined && found + length <= max ? found : -1
}

const onOneLine = (source: string): string => source.replace(/\n/g, ' ')

/** Pushes a formula that was written from `start` to `end` and moves behind it. */
function pushFormula(state: StateInline, start: number, end: number, content: string, silent: boolean): true {
  if (!silent) {
    const token = state.push('math_inline', 'math', 0)
    token.content = content
    token.meta = { source: state.src.slice(start, end) }
  }
  state.pos = end
  return true
}

/** `$…$`, or `$$…$$` with a closing run of exactly as many dollars, like code spans. */
function mathInlineRule(state: StateInline, silent: boolean): boolean {
  const src = state.src
  const start = state.pos
  if (src.charCodeAt(start) !== DOLLAR) return false
  let pos = start
  while (pos < state.posMax && src.charCodeAt(pos) === DOLLAR) pos++
  const length = pos - start
  if (length === 1) {
    const end = formulaEnd(src, start, state.posMax)
    if (end >= 0) return pushFormula(state, start, end + 1, onOneLine(src.slice(pos, end)), silent)
  } else {
    const end = closingRun(state, length, pos, state.posMax)
    if (end >= 0) {
      let content = onOneLine(src.slice(pos, end))
      // One space on each side is padding unless the content is only spaces. Not `/^ .*[^ ].* $/s`: its two
      // wildcards backtrack quadratically on long content that does not end with a space.
      if (content.length > 2 && content.startsWith(' ') && content.endsWith(' ') && /[^ ]/.test(content))
        content = content.slice(1, -1)
      return pushFormula(state, start, end + length, content, silent)
    }
  }
  if (!silent) state.pending += src.slice(start, pos)
  state.pos = pos
  return true
}

/** `\(…\)`, as language models often write formulas. */
function bracketFormulaRule(state: StateInline, silent: boolean): boolean {
  const { src, pos } = state
  if (src.charCodeAt(pos) !== BACKSLASH || src.charAt(pos + 1) !== '(') return false
  const end = bracketFormulaEnd(src, pos, state.posMax)
  return end >= 0 && pushFormula(state, pos, end + 2, onOneLine(src.slice(pos + 2, end)).trim(), silent)
}

/** The bracket that closes each `[` of the source, counted once for all `:math[` in it. */
const bracketsCache = new WeakMap<StateInline, Map<number, number>>()

function closingBrackets(state: StateInline): Map<number, number> {
  let pairs = bracketsCache.get(state)
  if (pairs) return pairs
  pairs = new Map()
  const open: number[] = []
  for (let i = 0; i < state.src.length; i++) {
    const char = state.src.charCodeAt(i)
    if (char === BACKSLASH) i++
    else if (char === 0x5b) open.push(i)
    else if (char === 0x5d && open.length) pairs.set(open.pop()!, i)
  }
  bracketsCache.set(state, pairs)
  return pairs
}

/** `:math[…]` with the source as it is, or `:math{source="…"}` for a source that does not fit between brackets. */
function mathDirective(state: StateInline, start: number, silent: boolean): boolean {
  const { src, posMax } = state
  const open = start + ':math'.length
  if (src.charCodeAt(open) === 0x5b) {
    const end = closingBrackets(state).get(open)
    return (
      end !== undefined &&
      end < posMax &&
      pushFormula(state, start, end + 1, onOneLine(readMathLabel(src.slice(open + 1, end))), silent)
    )
  }
  const parsed = src.charCodeAt(open) === 0x7b ? readAttrs(src, open, posMax, entities(state.md)) : undefined
  const source = parsed?.attrs['source']
  return parsed !== undefined && source !== undefined && pushFormula(state, start, parsed.end, source, silent)
}

function textDirectiveRule(state: StateInline, silent: boolean): boolean {
  const start = state.pos
  if (state.src.charCodeAt(start) !== COLON) return false
  const name = /^[A-Za-z]+/.exec(state.src.slice(start + 1, start + 8))?.[0]
  if (!name || !TEXT_DIRECTIVES.has(name)) return false
  if (name === 'math') return mathDirective(state, start, silent)
  const labelStart = start + 1 + name.length
  if (state.src.charCodeAt(labelStart) !== 0x5b) return false
  const end = state.md.helpers.parseLinkLabel(state, labelStart, false)
  if (end < 0) return false
  let after = end + 1
  let attrs: Record<string, string> = {}
  if (state.src.charCodeAt(after) === 0x7b) {
    const parsed = readAttrs(state.src, after, state.posMax, entities(state.md))
    if (parsed) {
      attrs = parsed.attrs
      after = parsed.end
    }
  }
  if (!silent) {
    const oldMax = state.posMax
    const open = state.push('text_directive_open', '', 1)
    open.info = name
    open.meta = { attrs }
    state.pos = labelStart + 1
    state.posMax = end
    state.md.inline.tokenize(state)
    state.push('text_directive_close', '', -1)
    state.posMax = oldMax
  }
  state.pos = after
  return true
}

export function directivePlugin(md: MarkdownIt): void {
  const alt = { alt: ['paragraph', 'reference', 'blockquote', 'list'] }
  md.block.ruler.before('table', 'container_directive', containerRule, alt)
  md.block.ruler.before('table', 'leaf_directive', leafRule, alt)
  md.block.ruler.before('table', 'math_block', mathBlockRule, alt)
  md.block.ruler.before('table', 'bracket_block', bracketBlockRule, alt)
  md.inline.ruler.before('escape', 'math_inline', mathInlineRule)
  md.inline.ruler.before('escape', 'bracket_formula', bracketFormulaRule)
  md.inline.ruler.before('escape', 'text_directive', textDirectiveRule)
}
