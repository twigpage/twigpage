import { idInPageSegment } from '@twigpage/schema/api'

/** The page (and block) an address inside the wiki points to. */
export interface PageTarget {
  pageId: string
  blockId: string | null
}

/**
 * Recognises every form in which content refers to a page of this wiki: `tp-page:<id>` (editor and imports),
 * `page:<id>` (Markdown), `/p/<id>`, `/p/<title>-<id>` and the full address. Null for everything else.
 */
export function pageTarget(address: string, publicUrl: string): PageTarget | null {
  const value = address.trim()
  const ref = /^(?:tp-)?page:([^#]+)(?:#(.+))?$/.exec(value)
  if (ref) return { pageId: ref[1]!.toLowerCase(), blockId: ref[2] ?? null }
  if (!/^(?:https?:)?\//i.test(value)) return null
  let url: URL
  const base = new URL(publicUrl)
  try {
    url = new URL(value, base)
  } catch {
    return null
  }
  // http and https of the same host are the same wiki; a proxy usually sends one to the other.
  if (url.host !== base.host) return null
  const prefix = base.pathname.replace(/\/+$/, '')
  const path = prefix && url.pathname.startsWith(`${prefix}/`) ? url.pathname.slice(prefix.length) : url.pathname
  const segment = /^\/p\/([^/]+)\/?$/.exec(path)?.[1]
  const pageId = segment ? idInPageSegment(segment)?.id : null
  return pageId ? { pageId, blockId: url.hash.length > 1 ? url.hash.slice(1) : null } : null
}

/** The form the publisher turns into an address on the site. */
export const siteLink = ({ pageId, blockId }: PageTarget): string => `page:${pageId}${blockId ? `#${blockId}` : ''}`
