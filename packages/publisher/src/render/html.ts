/** Escaping for text and attribute values. Every string that reaches HTML goes through one of these. */
export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export const attr = (name: string, value: string | number | null | undefined | false): string =>
  value === null || value === undefined || value === false ? '' : ` ${name}="${escapeHtml(String(value))}"`

const SAFE_SCHEMES = /^(https?:|mailto:|tel:)/i

/**
 * Links readers may follow: http, https, mailto and tel, plus same-page anchors. Anything else (javascript:, data:,
 * file:, unknown schemes) is refused. Control characters and spaces inside the scheme are a classic bypass, so the
 * check runs on the address without them.
 */
export function safeHref(href: string): string | null {
  const trimmed = href.trim()
  if (trimmed.startsWith('#')) return trimmed
  // biome-ignore lint/suspicious/noControlCharactersInRegex: browsers drop control characters in URLs, so the check must see them
  const compact = trimmed.replace(/[\u0000- \u007f-\u009f]/g, '')
  if (!SAFE_SCHEMES.test(compact)) return null
  try {
    const url = new URL(trimmed)
    if (!SAFE_SCHEMES.test(url.protocol)) return null
    return trimmed
  } catch {
    // Not parseable as a URL: refuse rather than guess.
    return null
  }
}

/** Short stable hash for class names and ids. */
export function shortHash(value: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 16777619)
    h2 = Math.imul(h2 ^ c, 2246822519)
  }
  return ((h1 >>> 0).toString(36) + (h2 >>> 0).toString(36)).slice(0, 10)
}

/** Colour names the editor uses. Anything else falls back to no colour, so classes stay predictable. */
const COLOURS = new Set(['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'])
export const colourClass = (prefix: 'c' | 'bg', colour: unknown): string | null =>
  typeof colour === 'string' && COLOURS.has(colour) ? `tp-${prefix}-${colour}` : null

export const classes = (...names: (string | null | undefined | false)[]): string => {
  const list = names.filter(Boolean)
  return list.length ? attr('class', list.join(' ')) : ''
}
