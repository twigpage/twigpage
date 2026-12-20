/**
 * Comment bodies are a small Markdown subset: bold, italic, code, links and lists. Mentions are `@[Name](user:<id>)`.
 * The composer shows mentions as `@Name` and keeps the ids aside, so people never see the raw syntax.
 */

export const MENTION_PATTERN = /@\[([^\]\n]{0,200})\]\(user:([0-9a-fA-F-]{36})\)/g

export interface MentionRef {
  id: string
  name: string
}

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'mention'; id: string; name: string }
  | { kind: 'code'; text: string }
  | { kind: 'bold'; children: InlineToken[] }
  | { kind: 'italic'; children: InlineToken[] }
  | { kind: 'link'; href: string; children: InlineToken[] }

export type BodyBlock =
  { kind: 'paragraph'; children: InlineToken[] } | { kind: 'list'; ordered: boolean; items: InlineToken[][] }

/** Links may only lead to web pages or mail, never run script. */
export function safeHref(href: string): string | null {
  const value = href.trim()
  if (/^(https?:\/\/|mailto:)/i.test(value)) return value
  if (value.startsWith('/') && !value.startsWith('//')) return value
  return null
}

const INLINE =
  /@\[([^\]\n]{0,200})\]\(user:([0-9a-fA-F-]{36})\)|`([^`\n]+)`|\*\*(?=\S)(.+?)\*\*|__(?=\S)(.+?)__|\*(?=\S)(.+?)\*|_(?=\S)(.+?)_|\[([^\]\n]+)\]\(([^)\s]+)\)/

/** Splits one line into inline tokens. Unknown syntax stays as text. */
export function parseInline(text: string): InlineToken[] {
  const out: InlineToken[] = []
  let rest = text
  while (rest.length > 0) {
    const match = INLINE.exec(rest)
    if (!match) {
      pushText(out, rest)
      break
    }
    if (match.index > 0) pushText(out, rest.slice(0, match.index))
    const [all, mentionName, mentionId, code, bold1, bold2, italic1, italic2, linkText, linkHref] = match
    if (mentionId !== undefined) out.push({ kind: 'mention', id: mentionId.toLowerCase(), name: mentionName ?? '' })
    else if (code !== undefined) out.push({ kind: 'code', text: code })
    else if (bold1 !== undefined || bold2 !== undefined)
      out.push({ kind: 'bold', children: parseInline((bold1 ?? bold2)!) })
    else if (italic1 !== undefined || italic2 !== undefined)
      out.push({ kind: 'italic', children: parseInline((italic1 ?? italic2)!) })
    else if (linkText !== undefined && linkHref !== undefined) {
      const href = safeHref(linkHref)
      if (href) out.push({ kind: 'link', href, children: parseInline(linkText) })
      else pushText(out, all)
    }
    rest = rest.slice(match.index + all.length)
  }
  return out
}

function pushText(out: InlineToken[], text: string) {
  const last = out[out.length - 1]
  if (last?.kind === 'text') last.text += text
  else out.push({ kind: 'text', text })
}

const BULLET = /^\s*[-*+]\s+(.*)$/
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/

/** Lines become paragraphs; runs of list lines become one list. */
export function parseBody(body: string): BodyBlock[] {
  const blocks: BodyBlock[] = []
  for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
    const bullet = BULLET.exec(line)
    const numbered = bullet ? null : NUMBERED.exec(line)
    if (bullet || numbered) {
      const ordered = !!numbered
      const item = parseInline((bullet ?? numbered)![1]!)
      const last = blocks[blocks.length - 1]
      if (last?.kind === 'list' && last.ordered === ordered) last.items.push(item)
      else blocks.push({ kind: 'list', ordered, items: [item] })
    } else if (line.trim() === '') {
      // Empty lines only separate paragraphs.
    } else {
      blocks.push({ kind: 'paragraph', children: parseInline(line) })
    }
  }
  return blocks
}

/** Ids of the people mentioned in a body, each once. */
export function mentionedIds(body: string): string[] {
  return [...new Set([...body.matchAll(MENTION_PATTERN)].map((match) => match[2]!.toLowerCase()))]
}

/** For the composer: `@[Name](user:id)` becomes `@Name`, and the mentions are returned to be kept aside. */
export function bodyToDraft(body: string): { text: string; mentions: MentionRef[] } {
  const mentions: MentionRef[] = []
  const text = body.replace(MENTION_PATTERN, (_all, name: string, id: string) => {
    if (!mentions.some((m) => m.id === id.toLowerCase())) mentions.push({ id: id.toLowerCase(), name })
    return `@${name}`
  })
  return { text, mentions }
}

/**
 * Turns the composer text back into a body. Only `@Name` of people picked from the list become mentions, longest
 * names first so that "@Sam Sample" wins over "@Sam".
 */
export function draftToBody(text: string, mentions: readonly MentionRef[]): string {
  const sorted = [...mentions].filter((m) => m.name.trim() !== '').sort((a, b) => b.name.length - a.name.length)
  if (sorted.length === 0) return text.trim()
  const escaped = sorted.map((m) => escapeRegExp(`@${m.name}`))
  const pattern = new RegExp(`(${escaped.join('|')})(?![\\p{L}\\p{N}_])`, 'gu')
  return text
    .replace(pattern, (match) => {
      const mention = sorted.find((m) => `@${m.name}` === match)!
      return `@[${mention.name.replace(/[[\]\n]/g, '')}](user:${mention.id})`
    })
    .trim()
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The `@query` the caret is in, if the person is typing a mention: from `@` to the caret, without line breaks. */
export function mentionQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const at = before.lastIndexOf('@')
  if (at < 0) return null
  if (at > 0 && !/\s|\(/.test(before.charAt(at - 1))) return null
  const query = before.slice(at + 1)
  if (query.length > 40 || /[\n@]/.test(query) || /\s{2}/.test(query)) return null
  return { start: at, query }
}

/** Replaces the `@query` before the caret with the picked person. Returns the new text and caret. */
export function insertMention(
  text: string,
  caret: number,
  start: number,
  person: MentionRef,
): { text: string; caret: number } {
  const inserted = `@${person.name} `
  return { text: text.slice(0, start) + inserted + text.slice(caret), caret: start + inserted.length }
}

/** Plain one-line excerpt, for collapsed threads. */
export function plainExcerpt(body: string | null, max = 140): string {
  if (body === null) return ''
  const text = body
    .replace(MENTION_PATTERN, (_all, name: string) => `@${name}`)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_]/g, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return [...text].length > max ? `${[...text].slice(0, max - 1).join('')}…` : text
}
