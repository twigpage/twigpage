/** File names come from browsers and archives. They are shown and sent back in headers, so they are cleaned once. */
export function cleanName(input: string): string {
  const base = input.split(/[/\\]/).pop() ?? ''
  const cleaned = base
    // Control characters, including line breaks that would end a header, and bidirectional overrides that disguise
    // the extension.
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+$/, '')
  return truncate(cleaned, 200) || 'file'
}

/** Shortens to at most `max` characters, keeping the extension and whole characters. */
function truncate(name: string, max: number): string {
  const chars = [...name]
  if (chars.length <= max) return name
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 && name.length - dot <= 16 ? [...name.slice(dot)] : []
  return chars.slice(0, max - extension.length).join('') + extension.join('')
}

/**
 * `Content-Disposition` with a plain ASCII fallback and the exact name in RFC 5987 encoding, which every current
 * browser prefers.
 */
export function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]/gu, '_').replace(/["\\%]/g, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/**
 * Every id-like string in a text. Used to find files that something refers to: counting too much keeps a file longer,
 * counting too little would delete a file that is still in use, so any mention of the id counts.
 */
export function idsIn(text: string): string[] {
  return [...new Set(text.match(UUID)?.map((id) => id.toLowerCase()) ?? [])]
}
