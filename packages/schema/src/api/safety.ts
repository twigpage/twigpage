import { z } from 'zod'

/*
 * Checks for untrusted input that the API types share: how deep a tree is nested and whether an address is safe to
 * store in a document. Everything here works without recursion, so hostile input cannot overflow the stack.
 */

/** Deepest block tree the API accepts (top-level blocks are level 1). Deeper trees are refused, not cut. */
export const MAX_BLOCK_DEPTH = 100
/** Deepest filter the API accepts: a condition alone is level 1, each group adds one. */
export const MAX_FILTER_DEPTH = 16

/**
 * Nesting depth of a tree of objects whose children are in the array `key`. A single object is level 1; an array
 * counts as a list of top-level nodes. Stops counting at `limit + 1`, so huge trees cost no more than needed.
 */
export function nestingDepth(value: unknown, key: string, limit: number): number {
  const stack: [unknown, number][] = Array.isArray(value) ? value.map((node) => [node, 1]) : [[value, 1]]
  let deepest = 0
  while (stack.length) {
    const [node, depth] = stack.pop()!
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue
    if (depth > deepest) deepest = depth
    if (deepest > limit) return limit + 1
    const children = (node as Record<string, unknown>)[key]
    if (Array.isArray(children)) for (const child of children) stack.push([child, depth + 1])
  }
  return deepest
}

/**
 * A recursive schema unrolled to `limit` levels: `level` builds one level from the schema of the level below, and
 * `deepest` is what the lowest level accepts as children. zod recurses once per level of input, and with `z.lazy`
 * hostile input overflowed the stack at a few hundred levels; unrolled, parsing stops at the limit with a normal
 * validation error. Plain schemas (no transform) keep parsing, encoding and JSON Schema working.
 */
export function boundedTree<T>(limit: number, level: (below: z.ZodType) => z.ZodType, deepest: z.ZodType) {
  let schema = deepest
  for (let i = 0; i < limit; i++) schema = level(schema)
  return schema as z.ZodType<T>
}

/** Where an address is used: a link people click, an image shown inline, or another embedded file. */
export type UrlUse = 'link' | 'image' | 'media'

const LINK_SCHEMES = new Set(['http', 'https', 'mailto', 'tel', 'sms', 'xmpp', 'ftp', 'ftps', 'tp-page', 'tp-file'])
const MEDIA_SCHEMES = new Set(['http', 'https', 'tp-file'])
/** Raster images only: SVG can carry script. */
const DATA_IMAGE = /^data:image\/(?:png|gif|jpeg|jpg|webp|avif|bmp)[;,]/

/** Characters a browser or a lenient renderer skips inside a scheme: controls, spaces and invisible format marks. */
function isIgnorable(code: number): boolean {
  return (
    code <= 0x20 ||
    (code >= 0x7f && code <= 0xa0) ||
    code === 0xad ||
    code === 0x34f ||
    code === 0x61c ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x17b4 ||
    code === 0x17b5 ||
    code === 0x180e ||
    (code >= 0x2000 && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202f) ||
    (code >= 0x205f && code <= 0x206f) ||
    code === 0x3000 ||
    code === 0x3164 ||
    code === 0xfeff ||
    code === 0xffa0
  )
}

/** The first `length` characters that are not ignorable, in lower case: enough to see a scheme and a media type. */
function significantPrefix(value: string, length = 64): string {
  let out = ''
  for (let i = 0; i < value.length && out.length < length; i++)
    if (!isIgnorable(value.charCodeAt(i))) out += value.charAt(i)
  return out.toLowerCase()
}

const NAMED: Record<string, string> = { colon: ':', tab: '\t', newline: '\n', nbsp: '\u00a0', sol: '/' }

/** Decodes character references, as a renderer that writes the address into HTML unescaped would. */
function decodeReferences(value: string): string {
  return value.replace(
    /&(?:#[xX]([0-9a-fA-F]{1,8});?|#([0-9]{1,10});?|([A-Za-z]{2,10});)/g,
    (whole, hex, dec, name) => {
      if (name !== undefined) return Object.hasOwn(NAMED, name.toLowerCase()) ? NAMED[name.toLowerCase()]! : whole
      const code = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    },
  )
}

/** Scheme of an address in lower case, as the most lenient reader would see it; '' for a relative address. */
const schemeOf = (prefix: string): string => /^([a-z][a-z0-9+.-]*):/.exec(prefix)?.[1] ?? ''

/**
 * Whether an address may be stored in a document. Relative addresses, anchors and the empty address are always
 * safe. Links allow web, mail, phone and our own `tp-page:`/`tp-file:` references; images also allow raster
 * `data:` images; other media only web addresses and `tp-file:`. Everything else (`javascript:`, `vbscript:`,
 * `data:text/html`, `file:`, unknown schemes) is refused, also when written with mixed case, entities, control
 * characters or whitespace inside.
 */
export function isSafeUrl(url: string, use: UrlUse = 'link'): boolean {
  if (typeof url !== 'string') return false
  for (const variant of new Set([url, decodeReferences(url), decodeReferences(decodeReferences(url))])) {
    const prefix = significantPrefix(variant)
    const scheme = schemeOf(prefix)
    if (scheme === '') continue
    if (use === 'image' && scheme === 'data' && DATA_IMAGE.test(prefix)) continue
    const allowed = use === 'link' ? LINK_SCHEMES : MEDIA_SCHEMES
    if (!allowed.has(scheme)) return false
  }
  return true
}

/** Upper bound for stored addresses; `data:` images may be longer and are better uploaded as files. */
export const MAX_URL_LENGTH = 8192
export const SafeLinkUrl = z
  .string()
  .max(MAX_URL_LENGTH)
  .refine((url) => isSafeUrl(url, 'link'), 'This address is not allowed in a link.')
export const SafeImageUrl = z
  .string()
  .max(MAX_URL_LENGTH)
  .refine((url) => isSafeUrl(url, 'image'), 'This address is not allowed for an image.')

export interface UnsafeUrl {
  /** Dot path inside the given value, for example `0.children.2.props.url`. */
  path: string
  url: string
  use: UrlUse
}

const BLOCK_URL_USE: Record<string, UrlUse> = {
  image: 'image',
  video: 'media',
  audio: 'media',
  file: 'media',
  bookmark: 'link',
}

/**
 * Addresses in editor block JSON (links in inline content and table cells, `url` of images, media and bookmarks)
 * that `isSafeUrl` refuses. Works on any shape and at any depth, so it can run before the blocks are validated.
 */
export function findUnsafeUrls(blocks: unknown): UnsafeUrl[] {
  const found: UnsafeUrl[] = []
  const stack: [unknown, string][] = [[blocks, '']]
  while (stack.length) {
    const [node, path] = stack.pop()!
    if (!node || typeof node !== 'object') continue
    const at = (key: string | number) => (path ? `${path}.${key}` : String(key))
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push([node[i], at(i)])
      continue
    }
    const record = node as Record<string, unknown>
    const type = typeof record['type'] === 'string' ? record['type'] : ''
    if (type === 'link' && typeof record['href'] === 'string' && !isSafeUrl(record['href'], 'link'))
      found.push({ path: at('href'), url: record['href'], use: 'link' })
    const use = Object.hasOwn(BLOCK_URL_USE, type) ? BLOCK_URL_USE[type] : undefined
    const props = record['props']
    if (use && props && typeof props === 'object') {
      const url = (props as Record<string, unknown>)['url']
      if (typeof url === 'string' && !isSafeUrl(url, use)) found.push({ path: at('props.url'), url, use })
    }
    // Visit in document order: children last, so they are taken from the stack after the content.
    for (const key of ['children', 'cells', 'rows', 'content'] as const)
      if (record[key] && typeof record[key] === 'object') stack.push([record[key], at(key)])
  }
  return found
}
