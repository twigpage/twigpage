/** A resource a page or style sheet would load from another host, or a script inside a page. */
export interface SelfContainedProblem {
  path: string
  problem: string
}

interface CheckedFile {
  path: string
  /** Null for stored files the build did not read; those are never markup or style sheets. */
  content: Uint8Array | string | null
}

const decoder = new TextDecoder()
const text = (content: Uint8Array | string) => (typeof content === 'string' ? content : decoder.decode(content))

/** Attributes through which an element loads something. Links (`<a href>`) are navigation, not loading. */
const LOADING: Record<string, string[]> = {
  script: ['src'],
  img: ['src', 'srcset'],
  source: ['src', 'srcset'],
  video: ['src', 'poster'],
  audio: ['src'],
  track: ['src'],
  iframe: ['src'],
  frame: ['src'],
  embed: ['src'],
  object: ['data'],
  input: ['src'],
  image: ['href', 'xlink:href'],
  use: ['href', 'xlink:href'],
  feimage: ['href', 'xlink:href'],
}
/** `<link rel=…>` values that make the browser fetch the target. */
const LOADING_RELS = /\b(stylesheet|icon|apple-touch-icon|preload|modulepreload|prefetch|manifest|mask-icon)\b/i

const TAG = /<([a-zA-Z][\w:-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/g
const ATTRIBUTE = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

const decodeEntities = (value: string) =>
  value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&colon;/gi, ':')
    .replace(/&sol;/gi, '/')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')

/** Whether loading `reference` from the file at `fileUrl` would leave the site's own origin. */
function isExternal(reference: string, fileUrl: URL): boolean {
  // Browsers drop these characters before they look at the scheme.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: browsers drop control characters in URLs, so the check must see them
  const cleaned = reference.replace(/[\u0000- \u007f-\u009f]/g, '')
  if (cleaned === '' || cleaned.startsWith('#')) return false
  let url: URL
  try {
    url = new URL(cleaned, fileUrl)
  } catch {
    return true
  }
  if (url.protocol === 'data:' || url.protocol === 'blob:') return false
  return url.origin !== fileUrl.origin
}

const srcsetUrls = (value: string) =>
  value
    .split(',')
    .map((part) => part.trim().split(/\s+/)[0] ?? '')
    .filter(Boolean)

/** `url(…)` and `@import` targets in CSS. */
function cssReferences(css: string): string[] {
  const found: string[] = []
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const match of withoutComments.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi))
    found.push((match[1] ?? match[2] ?? match[3] ?? '').replace(/\\/g, ''))
  for (const match of withoutComments.matchAll(/@import\s+(?:"([^"]*)"|'([^']*)')/gi))
    found.push(match[1] ?? match[2] ?? '')
  return found
}

function checkCss(css: string, fileUrl: URL, path: string, problems: SelfContainedProblem[]): void {
  for (const reference of cssReferences(css))
    if (isExternal(reference, fileUrl)) problems.push({ path, problem: `style loads ${reference}` })
}

function checkHtml(html: string, fileUrl: URL, path: string, problems: SelfContainedProblem[]): void {
  for (const match of html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi))
    checkCss(match[1] ?? '', fileUrl, path, problems)
  for (const match of html.matchAll(TAG)) {
    const name = match[1]!.toLowerCase()
    const attributes = new Map<string, string>()
    for (const a of match[2]!.matchAll(ATTRIBUTE))
      attributes.set(a[1]!.toLowerCase(), decodeEntities(a[2] ?? a[3] ?? a[4] ?? ''))
    if (name === 'script' && !attributes.has('src')) problems.push({ path, problem: 'inline script' })
    for (const [key, value] of attributes) {
      if (key.startsWith('on')) problems.push({ path, problem: `event handler ${key} on <${name}>` })
      if (key === 'style') checkCss(value, fileUrl, path, problems)
    }
    const names =
      name === 'link' ? (LOADING_RELS.test(attributes.get('rel') ?? '') ? ['href'] : []) : (LOADING[name] ?? [])
    for (const key of names) {
      const value = attributes.get(key)
      if (value === undefined) continue
      const references = key === 'srcset' ? srcsetUrls(value) : [value]
      for (const reference of references)
        if (isExternal(reference, fileUrl)) problems.push({ path, problem: `<${name}> loads ${reference}` })
    }
  }
}

/**
 * Finds everything in pages and style sheets that a browser would load from another host, and inline scripts or
 * event handlers, which a strict Content Security Policy blocks. An empty result means the site is self-contained.
 */
export function checkSelfContained(files: readonly CheckedFile[], baseUrl: string): SelfContainedProblem[] {
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`)
  const problems: SelfContainedProblem[] = []
  for (const file of files) {
    if (file.content === null) continue
    const fileUrl = new URL(file.path, base)
    if (/\.html?$/i.test(file.path)) checkHtml(text(file.content), fileUrl, file.path, problems)
    else if (/\.css$/i.test(file.path)) checkCss(text(file.content), fileUrl, file.path, problems)
    else if (/\.svg$/i.test(file.path)) checkHtml(text(file.content), fileUrl, file.path, problems)
  }
  return problems
}
