import { isUuid } from '../core/ids.ts'

/**
 * Comment bodies are a Markdown subset: bold, italic, code, links and lists. Mentions are `@[Name](user:<id>)`. The
 * browser renders them; the server only needs the mentioned people and a plain excerpt for notifications.
 */

const MENTION = /@\[([^\]\n]{0,200})\]\(user:([0-9a-fA-F-]{36})\)/g

/** Ids of the people mentioned in a body, each once. */
export function mentionedUsers(body: string): string[] {
  return [...new Set([...body.matchAll(MENTION)].map((match) => match[2]!.toLowerCase()))].filter(isUuid)
}

/** The body as one line of plain text, for excerpts in the app and in email. */
export function plainText(body: string, max = 200): string {
  // Only the start can reach the excerpt; the patterns below backtrack quadratically on long hostile lines.
  const text = body
    .slice(0, max * 8)
    .replace(MENTION, (_all, name: string) => `@${name}`)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([^\n]*?\S)\1/g, '$2')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return [...text].length > max ? `${[...text].slice(0, max - 1).join('')}…` : text
}
