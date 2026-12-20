/*
 * Page addresses. The last part of an address is `<title>-<id>`, for example `team-handbook-0193a5b2-…`. Only the id
 * says which page it is: the title is there for people who read the address. So an address with an old title, with
 * another title or with none at all leads to the same page, and renaming a page breaks no link.
 */

/** Text as it appears in addresses and file names: a to z, 0 to 9 and dashes. Empty if nothing of the text is left. */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '')
}

/** Longest title in an address. Longer titles end at the last whole word that fits. */
const MAX_TITLE_IN_ADDRESS = 60

function titleInAddress(title: string): string {
  const words = slugify(title)
  if (words.length <= MAX_TITLE_IN_ADDRESS) return words
  const cut = words.slice(0, MAX_TITLE_IN_ADDRESS + 1)
  const lastWord = cut.lastIndexOf('-')
  // One very long word is cut inside; otherwise the address would lose most of the title.
  return (lastWord >= MAX_TITLE_IN_ADDRESS / 2 ? cut.slice(0, lastWord) : cut.slice(0, MAX_TITLE_IN_ADDRESS)).replace(
    /-+$/,
    '',
  )
}

/**
 * The last part of a page's address: `<title>-<id>`, or the id alone for a page without a title or with a title that
 * has no letters or digits the address can show.
 */
export function pageSegment(pageId: string, title?: string | null): string {
  const words = title ? titleInAddress(title) : ''
  return words ? `${words}-${pageId}` : pageId
}

const ID_AT_END = /(?:^|-)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const HEX_AT_END = /(?:^|-)([0-9a-f]{32})$/i

export interface IdInSegment {
  /** The id in the usual form with dashes. */
  id: string
  /**
   * False for 32 characters without dashes: that is how older addresses and addresses of imported pages are written,
   * and there it may also be the id the page had in the system it came from.
   */
  certain: boolean
}

/**
 * Reads the id at the end of the last part of a page address: `<id>`, `<title>-<id>`, or one of the two with the id
 * written without dashes. Whatever stands in front of the id is ignored. Null if the part ends in no id.
 */
export function idInPageSegment(segment: string): IdInSegment | null {
  const id = ID_AT_END.exec(segment)?.[1]
  if (id) return { id: id.toLowerCase(), certain: true }
  const hex = HEX_AT_END.exec(segment)?.[1]?.toLowerCase()
  if (!hex) return null
  return { id: hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'), certain: false }
}
