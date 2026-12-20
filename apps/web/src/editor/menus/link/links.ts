import { parsePageRef } from '@twigpage/schema/editor'
import { idFromSegment, isUuid } from '../../../lib/page-url.ts'

/** A `tp-page:` reference whose page id is a real id; the schema's parser accepts any text there. */
const pageRefOf = (value: string) => {
  const ref = parsePageRef(value)
  return ref && isUuid(ref.pageId) ? ref : null
}

const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:', 'ftp:', 'ftps:', 'sms:', 'xmpp:'])

/**
 * Addresses a link in a page may have. Everything a browser could run (`javascript:`, `data:`) is refused at every way
 * into the document: typing, pasting and importing. Our own references (`tp-page:`) and paths inside the app are
 * allowed.
 */
export function isValidLink(href: string): boolean {
  const value = href.trim()
  if (!value) return false
  if (value.startsWith('tp-page:')) return pageRefOf(value) !== null
  if (value.startsWith('/') && !value.startsWith('//')) return true
  if (value.startsWith('#')) return true
  try {
    return ALLOWED_SCHEMES.has(new URL(value).protocol)
  } catch {
    // Not a full address: BlockNote adds `https://` to bare domains before asking.
    return false
  }
}

export interface OwnPageTarget {
  pageId: string
  blockId: string | null
}

/**
 * The page (and block) an address points to, if it is a page of this installation: `tp-page:<id>#<block>`,
 * `/p/<segment>#<block>` or the same with our own origin in front. Addresses of other sites give null.
 */
export function ownPageFromUrl(href: string, origin: string = window.location.origin): OwnPageTarget | null {
  const value = href.trim()
  if (value.startsWith('tp-page:')) {
    const ref = pageRefOf(value)
    return ref ? { pageId: ref.pageId.toLowerCase(), blockId: ref.blockId } : null
  }
  let url: URL
  try {
    url = new URL(value, origin)
  } catch {
    return null
  }
  if (url.origin !== origin) return null
  // Bare relative words like "notes" resolve against the origin too; only real page paths count.
  if (!value.startsWith('/') && !value.startsWith(origin)) return null
  const match = /^\/p\/([^/]+)\/?$/.exec(url.pathname)
  if (!match) return null
  const pageId = idFromSegment(match[1]!)
  if (!pageId) return null
  const blockId = url.hash.length > 1 ? decodeURIComponent(url.hash.slice(1)) : null
  return { pageId, blockId }
}
