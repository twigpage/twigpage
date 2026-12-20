/** Only web addresses become bookmarks; anything else (scripts, data) is refused. */
export function normaliseBookmarkUrl(input: string): string | null {
  const value = input.trim()
  if (!value) return null
  // `example.com:8080` and `localhost:3000` are hosts with a port, not schemes.
  const withScheme = /^[a-z][a-z0-9+-]*:(?!\d)/i.test(value) ? value : `https://${value}`
  try {
    const url = new URL(withScheme)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (!url.hostname.includes('.') && url.hostname !== 'localhost') return null
    return url.toString()
  } catch {
    return null
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '')
  } catch {
    return url
  }
}
