import { slugify } from '../render/blocks.ts'
import type { PublishPage, SiteSettings } from '../types.ts'

/** A published page with its place in the tree. */
export interface PageNode {
  page: PublishPage
  parent: PageNode | null
  children: PageNode[]
  /** Link-only pages and everything below them are left out of navigation, search, sitemap and other pages. */
  listed: boolean
  /** The link-only part of the tree the page lies in, as the topmost link-only page; null for listed pages. */
  part: PageNode | null
  depth: number
}

export interface PagePath {
  /** File path relative to the site folder, e.g. `guides/setup.html`. */
  file: string
  /** Address relative to `baseUrl`, e.g. `guides/setup`; empty for the root page. */
  link: string
}

/** Paths the publisher writes itself. A page never gets one of them. */
const RESERVED_FILES = new Set(['404.html', 'sitemap.xml', 'robots.txt', 'index.html'])
const RESERVED_FOLDERS = ['assets/', 'media/', 'pagefind/']

/** Builds the page tree below the root. Pages whose parent is missing are reported and left out. */
export function buildTree(pages: readonly PublishPage[], warn: (message: string) => void): PageNode[] {
  const roots = pages.filter((page) => page.parentId === null)
  if (roots.length === 0) {
    if (pages.length) warn('No root page: nothing was published.')
    return []
  }
  if (roots.length > 1) warn(`Several pages without a parent; only "${roots[0]!.title}" is published as the root.`)
  const byParent = new Map<string, PublishPage[]>()
  for (const page of pages) {
    if (page.parentId === null) continue
    const list = byParent.get(page.parentId) ?? []
    list.push(page)
    byParent.set(page.parentId, list)
  }
  const nodes: PageNode[] = []
  const seen = new Set<string>()
  const visit = (page: PublishPage, parent: PageNode | null): PageNode => {
    seen.add(page.id)
    const node: PageNode = {
      page,
      parent,
      children: [],
      listed: !page.linkOnly && (parent === null || parent.listed),
      part: parent?.part ?? null,
      depth: parent ? parent.depth + 1 : 0,
    }
    if (!node.listed) node.part ??= node
    nodes.push(node)
    for (const child of byParent.get(page.id) ?? []) if (!seen.has(child.id)) node.children.push(visit(child, node))
    return node
  }
  visit(roots[0]!, null)
  const missing = pages.length - nodes.length
  if (missing > 0) warn(`Left out ${missing} page(s) that are not below the root page.`)
  return nodes
}

/**
 * Whether title and address of `target` may appear on the page `from`. A link-only page counts like one that is not
 * published, except for the pages of its own link-only part, which may refer to each other.
 */
export const mayName = (from: PageNode | null, target: PageNode): boolean =>
  target.listed || target.part === (from?.part ?? null)

const pageSlug = (node: PageNode): string => slugify(node.page.title) || `page-${compactId(node.page.id).slice(0, 8)}`
const compactId = (id: string): string => id.replace(/-/g, '')
const safeSegment = (value: string): string => value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** An id in the dashed UUID form loses its dashes, like `{id}` and like the addresses of the system it comes from. */
const sourceSegment = (value: string): string =>
  UUID.test(value) ? value.replaceAll('-', '').toLowerCase() : safeSegment(value)
/** The title with its case kept: every run of other characters than ASCII letters and digits becomes one dash. */
export const titleSegment = (title: string): string =>
  title
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 150)
    .replace(/-+$/, '')
const OWN_PLACEHOLDER = /\{(slug|id|sourceId|path|title)\}/

/** Fills a pattern. A suffix (for collisions) goes onto the page's own part, so file and link stay in step. */
function fill(
  pattern: string,
  node: PageNode,
  slugs: Map<PageNode, string>,
  suffixOf: (n: PageNode) => string,
): string {
  const suffix = suffixOf(node)
  const own = (value: string) => `${value}${suffix}`
  // Ancestors keep their own suffix, so a renamed parent moves its children along.
  const ancestorSlugs: string[] = []
  for (let n = node.parent; n?.parent; n = n.parent) ancestorSlugs.unshift(slugs.get(n)! + suffixOf(n))
  const values: Record<string, string> = {
    slug: own(slugs.get(node)!),
    id: own(compactId(node.page.id)),
    sourceId: own(sourceSegment(node.page.sourceId ?? '') || compactId(node.page.id)),
    path: [...ancestorSlugs, own(slugs.get(node)!)].join('/'),
  }
  const title = titleSegment(node.page.title)
  // A title without letters or digits leaves no trace, not even the dash that joined it to the rest.
  const withTitle = title
    ? pattern.replaceAll('{title}', own(title))
    : pattern.replace(/\{title\}-|-\{title\}|\{title\}/g, '')
  let result = withTitle.replace(/\{(slug|id|sourceId|path)\}/g, (_, key: string) => values[key]!)
  // A pattern without any page placeholder would give every page the same path.
  if (suffix && !OWN_PLACEHOLDER.test(title ? pattern : withTitle)) result = result.replace(/(\.html)?$/, `${suffix}$1`)
  return outsideReservedFolders(cleanPath(result))
}

/** A pattern that points into one of the publisher's folders moves to a sibling folder; suffixes could not help. */
const outsideReservedFolders = (path: string): string =>
  RESERVED_FOLDERS.some((folder) => `${path.toLowerCase()}/`.startsWith(folder)) ? `_${path}` : path

/** No empty segments, no dot segments: a pattern must never reach outside the site folder. */
const cleanPath = (path: string): string =>
  path
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
    .join('/')

export const isReserved = (file: string): boolean =>
  RESERVED_FILES.has(file.toLowerCase()) || RESERVED_FOLDERS.some((folder) => file.toLowerCase().startsWith(folder))

/**
 * Gives every page a file path and a link. When two pages end up on the same path, the page that had it in the last
 * run keeps it, otherwise the lower page id; the other one gets `-2`, `-3`, … on its own part. The result depends
 * only on the input, so runs that change nothing give the same paths.
 */
export function assignPaths(nodes: readonly PageNode[], site: SiteSettings): Map<string, PagePath> {
  const slugs = new Map<PageNode, string>(nodes.map((node) => [node, pageSlug(node)]))
  const suffixes = new Map<PageNode, number>()
  const result = new Map<string, PagePath>()
  const lastPath = (node: PageNode) => node.page.previousPaths.at(-1)
  const priority = (a: PageNode, b: PageNode, file: string) => {
    const aOwned = lastPath(a) === file ? 0 : 1
    const bOwned = lastPath(b) === file ? 0 : 1
    return aOwned - bOwned || (a.page.id < b.page.id ? -1 : a.page.id > b.page.id ? 1 : 0)
  }
  const suffixOf = (node: PageNode) => {
    const n = suffixes.get(node)
    return n ? `-${n}` : ''
  }
  // Every round settles at least one page for good, so the loop ends; usually it runs once or twice.
  for (let round = 0; round <= nodes.length + 1; round++) {
    result.clear()
    const files = new Map<string, PageNode[]>()
    const links = new Map<string, PageNode[]>()
    for (const node of nodes) {
      // The root page is always the start page of the folder.
      const path =
        node.parent === null
          ? { file: 'index.html', link: '' }
          : { file: fill(site.filePattern, node, slugs, suffixOf), link: fill(site.linkPattern, node, slugs, suffixOf) }
      result.set(node.page.id, path)
      for (const [map, key] of [
        [files, path.file.toLowerCase()],
        [links, path.link.toLowerCase()],
      ] as const) {
        const list = map.get(key) ?? []
        list.push(node)
        map.set(key, list)
      }
    }
    // A page that loses several ways in one round still moves one step only.
    const losers = new Set<PageNode>()
    for (const node of nodes) {
      const path = result.get(node.page.id)!
      if (node.parent && (isReserved(path.file) || path.link === '')) losers.add(node)
    }
    for (const group of [...files.values(), ...links.values()]) {
      if (group.length < 2) continue
      const file = result.get(group[0]!.page.id)!.file
      const sorted = [...group].sort((a, b) => (a.parent === null ? -1 : b.parent === null ? 1 : priority(a, b, file)))
      for (const loser of sorted.slice(1)) losers.add(loser)
    }
    for (const node of losers) suffixes.set(node, (suffixes.get(node) ?? 1) + 1)
    const changed = losers.size > 0
    if (!changed) return result
  }
  return result
}

/** The path below the host that `baseUrl` points to, always ending in `/`. */
export function basePath(baseUrl: string): string {
  const path = new URL(baseUrl).pathname
  return path.endsWith('/') ? path : `${path}/`
}
