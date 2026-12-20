/** Ids and addresses of the source. Ids come with or without dashes; addresses in many forms. */

const HEX32 = /^[0-9a-f]{32}$/i
const ID_IN_TEXT = /([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})$/i
const SOURCE_HOSTS = /(^|\.)(notion\.so|notion\.site|notion\.com)$/i

/** The id in its dashed form, or null if it is no id. */
export function normaliseId(value: string): string | null {
  const plain = value.trim().replaceAll('-', '').toLowerCase()
  if (!HEX32.test(plain)) return null
  return `${plain.slice(0, 8)}-${plain.slice(8, 12)}-${plain.slice(12, 16)}-${plain.slice(16, 20)}-${plain.slice(20)}`
}

export const compactId = (id: string): string => id.replaceAll('-', '')

/** The canonical address of an object, for reports. */
export const sourceUrl = (id: string): string => `https://www.notion.so/${compactId(id)}`

export interface Address {
  /** Page or database id. */
  id: string
  /** Block on that page (`#…`). */
  blockId: string | null
}

const lastId = (segment: string): string | null => {
  const match = ID_IN_TEXT.exec(segment)
  return match ? normaliseId(match[1]!) : null
}

/**
 * Reads every address form of the source: bare ids with or without dashes, `/Title-<id>`, workspace paths, published
 * sites, `?v=` for a database view (the database is meant), `?p=` for a page opened on top of another, and `#<block>`.
 */
export function parseAddress(input: string): Address | null {
  const value = input.trim()
  const bare = normaliseId(value)
  if (bare) return { id: bare, blockId: null }
  let url: URL
  try {
    url = new URL(value.startsWith('/') ? `https://www.notion.so${value}` : value)
  } catch {
    try {
      url = new URL(`https://${value}`)
    } catch {
      return null
    }
    if (!SOURCE_HOSTS.test(url.hostname)) return null
  }
  if (!['http:', 'https:'].includes(url.protocol) || !SOURCE_HOSTS.test(url.hostname)) return null
  const peek = url.searchParams.get('p')
  const segments = url.pathname.split('/').filter(Boolean)
  const id = (peek && normaliseId(peek)) || (segments.length ? lastId(decodeURIComponent(segments.at(-1)!)) : null)
  if (!id) return null
  const fragment = url.hash.replace(/^#/, '')
  const blockId = fragment ? normaliseId(fragment) : null
  return { id, blockId }
}

/** True for addresses that point into the source, also when they cannot be resolved. */
export const isSourceAddress = (input: string): boolean => parseAddress(input) !== null && !normaliseId(input.trim())
