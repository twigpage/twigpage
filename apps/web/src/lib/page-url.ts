import { idInPageSegment, pageSegment } from '@twigpage/schema/api'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isUuid = (value: string): boolean => UUID.test(value)

/**
 * Reads the id out of the last part of a page address: `<title>-<id>` or the id alone, also written as 32 characters
 * without dashes. Returns the id in UUID form, or null if the part holds none.
 */
export const idFromSegment = (segment: string): string | null => idInPageSegment(segment)?.id ?? null

/**
 * The address of a page inside the app. The title makes the address readable; pass null where it is not known. Only
 * the id decides which page opens, and the address of an open page is put right once its title is known.
 */
export function pagePath(pageId: string, title: string | null | undefined, blockId?: string | null): string {
  return `/p/${pageSegment(pageId, title)}${blockId ? `#${encodeURIComponent(blockId)}` : ''}`
}

export const absolutePageUrl = (pageId: string, title: string | null | undefined, blockId?: string | null): string =>
  `${window.location.origin}${pagePath(pageId, title, blockId)}`

/** The id of the page a path leads to, or null for every other place of the app. */
export function pageIdOfPath(pathname: string): string | null {
  const match = /^\/(?:p\/)?([^/]+)\/?$/.exec(pathname)
  return match ? idFromSegment(match[1]!) : null
}

/**
 * Where a path leads, without the title in it. A page whose title changes gets a new address but stays the same
 * place: nothing that asks "has the person gone elsewhere?" may take that for leaving.
 */
export function placeOf(pathname: string): string {
  const pageId = pageIdOfPath(pathname)
  return pageId ? `/p/${pageId}` : pathname
}
