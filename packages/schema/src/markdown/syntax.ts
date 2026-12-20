/** Small helpers for the Markdown syntax we write: attribute lists, labels, fences. */

/** Attribute list for directives: `{key=value key2="with space"}`. Empty values and `undefined` are left out. */
export function directiveAttributes(attrs: Record<string, string | number | undefined>): string {
  const parts: string[] = []
  for (const [key, raw] of Object.entries(attrs)) {
    if (raw === undefined || raw === '') continue
    const value = String(raw)
    parts.push(/^[A-Za-z0-9_.:/#+-]+$/.test(value) ? `${key}=${value}` : `${key}="${quoteValue(value)}"`)
  }
  return parts.length ? `{${parts.join(' ')}}` : ''
}

const quoteValue = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/\n/g, '&#10;')
    .replace(/\r/g, '&#13;')
    .replace(/\t/g, '&#9;')

/** Index of the `]` that closes the `[` at `start`, honouring escapes and nesting; -1 if there is none. */
export function labelEnd(src: string, start: number, max: number): number {
  let depth = 0
  for (let i = start; i < max; i++) {
    const ch = src.charCodeAt(i)
    if (ch === 0x5c) i++
    else if (ch === 0x5b) depth++
    else if (ch === 0x5d && --depth === 0) return i
  }
  return -1
}

/** Our own attribute prefix inside text blocks and table cells: `{align=center text=red}`. */
export function prefixAttributes(attrs: Record<string, string | number | undefined>): string {
  const parts: string[] = []
  for (const [key, raw] of Object.entries(attrs)) {
    if (raw === undefined || raw === '') continue
    const value = String(raw).replace(/["}\n\r]/g, '')
    parts.push(/^[A-Za-z0-9#_.-]+$/.test(value) ? `${key}=${value}` : `${key}="${value}"`)
  }
  return parts.length ? `{${parts.join(' ')}}` : ''
}

const PREFIX_PAIR = /\s*([A-Za-z-]+)=(?:"([^"\n}]*)"|([A-Za-z0-9#_.-]+))/y

/**
 * Reads a `{key=value …}` prefix. Returns undefined unless every key is allowed. A scanner instead of one regular
 * expression: with optional space between pairs, a bare value and the next key could be split in exponentially many
 * ways, and a hundred characters stalled the reader.
 */
export function readPrefixAttributes(
  text: string,
  allowed: ReadonlySet<string>,
): { attrs: Record<string, string>; length: number } | undefined {
  if (text.charAt(0) !== '{') return undefined
  const attrs: Record<string, string> = {}
  let pos = 1
  let pairs = 0
  for (;;) {
    PREFIX_PAIR.lastIndex = pos
    const pair = PREFIX_PAIR.exec(text)
    if (!pair) break
    const key = pair[1]!
    if (!allowed.has(key)) return undefined
    attrs[key] = pair[2] ?? pair[3] ?? ''
    pos = PREFIX_PAIR.lastIndex
    pairs++
  }
  if (pairs === 0) return undefined
  while (pos < text.length && /\s/.test(text.charAt(pos))) pos++
  if (text.charAt(pos) !== '}') return undefined
  const end = pos + 1
  // The space after the prefix is optional: `{background=yellow}2` is meant as a colour as much as with a space.
  return { attrs, length: end + (text.charAt(end) === ' ' ? 1 : 0) }
}

/**
 * Joins soft line breaks into spaces, dropping the spaces and tabs around each break, like every renderer. Written
 * as a loop: `/[ \t]*\n[ \t]*\/g` rescans a long run of spaces from each of its positions (quadratic).
 */
export function joinLines(text: string): string {
  if (!text.includes('\n')) return text
  const lines = text.split('\n')
  return lines
    .map((line, index) => {
      let start = 0
      let end = line.length
      if (index > 0) while (start < end && (line[start] === ' ' || line[start] === '\t')) start++
      if (index < lines.length - 1) while (end > start && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--
      return line.slice(start, end)
    })
    .join(' ')
}

/** Longest run of `char` in `text`. */
export function longestRun(text: string, char: string): number {
  let best = 0
  let run = 0
  for (const ch of text) {
    run = ch === char ? run + 1 : 0
    if (run > best) best = run
  }
  return best
}

/** A code span or inline math with a fence longer than any run inside, padded where Markdown would strip. */
export function fencedSpan(text: string, char: string, minimum: number): string {
  const fence = char.repeat(Math.max(minimum, longestRun(text, char) + 1))
  const allSpaces = /^ +$/.test(text)
  const pad =
    text.startsWith(char) ||
    text.endsWith(char) ||
    (!allSpaces && text.startsWith(' ') && text.endsWith(' ') && text.length > 1)
  return pad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`
}

/** Link destination: bare where that is unambiguous, in angle brackets otherwise. */
export function linkDestination(href: string): string {
  const clean = href.replace(/[\r\n]/g, (c) => (c === '\n' ? '%0A' : '%0D'))
  if (clean === '') return '<>'
  if (/^[^\s<>()\\`]*$/.test(clean) && !/&#?[A-Za-z0-9]+;/.test(clean)) return clean
  return `<${clean.replace(/[\\<>]/g, (c) => `\\${c}`).replace(/&(?=#?[A-Za-z0-9]+;)/g, '\\&')}>`
}

export const linkTitle = (title: string): string =>
  `"${title.replace(/[\\"]/g, (c) => `\\${c}`).replace(/&(?=#?[A-Za-z0-9]+;)/g, '\\&')}"`

export function isUnicodeWhitespace(ch: string): boolean {
  return ch === '' || /\s/u.test(ch)
}

export function isUnicodePunctuation(ch: string): boolean {
  return /[\p{P}\p{S}]/u.test(ch)
}
