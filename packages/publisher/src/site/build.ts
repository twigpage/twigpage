import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { markdownToBlocks } from '@twigpage/schema/markdown'
import {
  type FileAsset,
  inlineText,
  type RenderContext,
  renderBlocks,
  renderToc,
  TOC_MARKER,
} from '../render/blocks.ts'
import { escapeHtml } from '../render/html.ts'
import { pageRefOf } from '../render/inline.ts'
import { externaliseStyles, StyleSheet } from '../render/styles.ts'
import { createCodeHighlighter, renderMath } from '../render/tools.ts'
import type { Block, CellValue, PublishPage, ResolvedDatabaseView, SiteFile, SiteInput, SiteResult } from '../types.ts'
import { checkSelfContained } from './check.ts'
import { baseCss, SEARCH_SCRIPT } from './css.ts'
import { imageSize, mediaPath, needsContentForPath, sha256 } from './files.ts'
import { textsFor } from './i18n.ts'
import { type PageView, renderPage, renderRedirect, type SiteChrome } from './layout.ts'
import { assignPaths, basePath, buildTree, isReserved, mayName, type PageNode, type PagePath } from './paths.ts'

const require = createRequire(import.meta.url)
const encoder = new TextEncoder()

/** Up to this many listed pages the sidebar shows the whole tree; larger sites show the branch of the page. */
const FULL_NAVIGATION_LIMIT = 200

/** What the pages refer to, collected before rendering so that everything can be loaded once. */
interface Usage {
  fileIds: Set<string>
  anchors: Set<string>
  diagrams: Set<string>
  languages: Set<string>
}

const FILE_PREFIX = 'tp-file:'
const str = (value: unknown): string => (typeof value === 'string' ? value : '')

function collectInline(content: unknown, usage: Usage): void {
  if (!content || typeof content !== 'object') return
  if (!Array.isArray(content)) {
    // Table content: rows of cells, each a cell object or plain inline content.
    for (const row of (content as { rows?: { cells?: unknown[] }[] }).rows ?? [])
      for (const cell of row.cells ?? [])
        collectInline(
          cell && typeof cell === 'object' && 'content' in cell ? (cell as { content: unknown }).content : cell,
          usage,
        )
    return
  }
  for (const item of content as {
    type?: string
    href?: unknown
    content?: unknown
    props?: Record<string, unknown>
  }[]) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'link') {
      const href = str(item.href)
      if (href.startsWith(FILE_PREFIX)) usage.fileIds.add(href.slice(FILE_PREFIX.length))
      const anchor = pageRefOf(href)?.blockId
      if (anchor) usage.anchors.add(anchor)
      collectInline(item.content, usage)
    }
    if (item.type === 'pageMention' && str(item.props?.['blockId'])) usage.anchors.add(str(item.props?.['blockId']))
  }
}

function collectBlocks(blocks: readonly Block[], usage: Usage): void {
  for (const block of blocks) {
    const url = str(block.props?.['url'])
    if (url.startsWith(FILE_PREFIX)) usage.fileIds.add(url.slice(FILE_PREFIX.length))
    const anchor = pageRefOf(url)?.blockId
    if (anchor) usage.anchors.add(anchor)
    if (block.type === 'codeBlock') usage.languages.add(str(block.props?.['language']) || 'text')
    if (block.type === 'mermaid') usage.diagrams.add(plainText(block.content))
    if (block.type !== 'codeBlock' && block.type !== 'mermaid' && block.type !== 'math')
      collectInline(block.content, usage)
    if (block.children) collectBlocks(block.children, usage)
  }
}

const plainText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((item) => (typeof item === 'string' ? item : str((item as { text?: unknown })?.text))).join('')
      : ''

const usesMath = (html: string) => html.includes('class="katex')

/** A diagram is embedded as markup, so it must not carry anything that runs. */
const passiveDiagram = (svg: string) => !/<script|\son[a-z]+\s*=|javascript:/i.test(svg)

function siteFile(path: string, content: Uint8Array | string, kind: SiteFile['kind']): SiteFile {
  const bytes = typeof content === 'string' ? encoder.encode(content) : content
  return { path, content: bytes, sha256: sha256(bytes), kind }
}

const hashed = (name: string, extension: string, content: Uint8Array | string) =>
  `assets/${name}.${sha256(content).slice(0, 12)}.${extension}`

/**
 * Gives every referenced file a content-hashed name below `media/`. A file whose checksum the caller knows is not read
 * here (unless it is SVG, which is checked for script, or an image of unknown size): its content is loaded only when
 * it is uploaded, so a large site does not hold all its images in memory.
 */
async function loadFiles(input: SiteInput, ids: Iterable<string>, warn: (message: string) => void) {
  const assets = new Map<string, FileAsset>()
  const files: SiteFile[] = []
  const written = new Set<string>()
  for (const fileId of ids) {
    const info = await input.files.info(fileId)
    if (!info) {
      warn(`Left out a file that is not available (${fileId}).`)
      continue
    }
    const known = info.sha256 && /^[0-9a-f]{64}$/.test(info.sha256) ? info.sha256 : null
    const image = info.mimeType.toLowerCase().startsWith('image/')
    const sized = !!(info.width && info.height)
    const read = !known || needsContentForPath(info) || (image && !sized)
    const content = read ? await input.files.read(fileId) : null
    const hash = known ?? sha256(content!)
    const { path, mimeType } = mediaPath(fileId, info, content, hash)
    const size = sized ? { width: info.width!, height: info.height! } : image && content ? imageSize(content) : null
    if (!written.has(path)) {
      // Only what has to be checked as markup (SVG) or could not be loaded again cheaply stays in memory.
      const keep = content && (!known || needsContentForPath(info)) ? content : null
      files.push({
        path,
        content: keep,
        sha256: hash,
        kind: 'asset',
        fileId,
        ...(keep ? {} : { load: () => input.files.read(fileId) }),
      })
      written.add(path)
    }
    assets.set(fileId, {
      href: path,
      name: info.name,
      size: content?.byteLength ?? info.size,
      mimeType,
      width: size?.width ?? null,
      height: size?.height ?? null,
    })
  }
  return { assets, files }
}

/** Number of built-in cover gradients, the same list as in the editor (`apps/web/src/page/PageHeader.tsx`). */
const COVER_GRADIENTS = 8

/** The cover above the title, as markup without inline style: gradients are classes of the site's style sheet. */
function coverHtml(
  cover: string | null,
  file: (fileId: string) => { href: string; width: number | null; height: number | null } | undefined,
  warn: (message: string) => void,
): string {
  if (!cover) return ''
  const gradient = /^gradient:(\d+)$/.exec(cover)
  if (gradient)
    return `<div class="tp-cover tp-cover-${Number(gradient[1]) % COVER_GRADIENTS}" aria-hidden="true"></div>`
  if (cover.startsWith(FILE_PREFIX)) {
    const asset = file(cover.slice(FILE_PREFIX.length))
    if (!asset) return ''
    return `<img class="tp-cover" src="${escapeHtml(asset.href)}" alt=""${asset.width ? ` width="${asset.width}"` : ''}${asset.height ? ` height="${asset.height}"` : ''}>`
  }
  warn('The cover is left out: it is an image on another host, and a published site loads nothing from elsewhere.')
  return ''
}

/** KaTeX's style sheet with its fonts as hashed files; only the woff2 variant, which every current browser reads. */
async function katexFiles(): Promise<{ css: string; files: SiteFile[] }> {
  const cssPath = require.resolve('katex/dist/katex.min.css')
  let css = await readFile(cssPath, 'utf8')
  const files: SiteFile[] = []
  const fonts = new Map<string, string>()
  for (const match of css.matchAll(/url\((fonts\/[^)]+\.woff2)\)/g)) {
    const font = match[1]!
    if (fonts.has(font)) continue
    const content = await readFile(join(dirname(cssPath), font))
    const name = font.slice('fonts/'.length).replace(/\.woff2$/, '')
    const path = hashed(`fonts/${name}`, 'woff2', content)
    fonts.set(font, path)
    files.push(siteFile(path, content, 'asset'))
  }
  // The style sheet lies in assets/, next to the fonts folder.
  css = css.replace(
    /src:url\((fonts\/[^)]+\.woff2)\) format\("woff2"\)(,url\([^)]+\) format\("[^"]+"\))*/g,
    (_, font: string) => {
      return `src:url(${fonts.get(font)!.slice('assets/'.length)}) format("woff2")`
    },
  )
  return { css, files }
}

/** How many sites are using the Pagefind service right now: one process per thread, shared by all of them. */
let searchUsers = 0

/** Search index of the listed pages, built offline with Pagefind's Node API. */
async function searchFiles(pages: { url: string; html: string }[], language: string, warn: (message: string) => void) {
  const pagefind = await import('pagefind')
  searchUsers++
  try {
    const { index, errors } = await pagefind.createIndex({ forceLanguage: language.slice(0, 2).toLowerCase() })
    if (!index) throw new Error(`Search index failed: ${errors.join('; ')}`)
    try {
      for (const page of pages) {
        const result = await index.addHTMLFile({ url: page.url, content: page.html })
        if (result.errors.length) warn(`Search index: ${result.errors.join('; ')}`)
      }
      const output = await index.getFiles()
      if (output.errors.length) throw new Error(`Search index failed: ${output.errors.join('; ')}`)
      return output.files
    } finally {
      // Frees the memory now if another site keeps the service running; after a failure there is nothing to free.
      await index.deleteIndex().catch(() => undefined)
    }
  } finally {
    // Closing stops the process for everybody, so only the last one may do it.
    if (--searchUsers === 0) await pagefind.close()
  }
}

/**
 * A view without rows and values that stand for pages the reader must not be told about. The caller leaves them out
 * already; a link-only page that slipped through would show its title to everybody.
 */
function viewFor(view: ResolvedDatabaseView, hidden: (pageId: string) => boolean): ResolvedDatabaseView | undefined {
  if (hidden(view.databaseId)) return undefined
  const clean = (value: CellValue): CellValue => {
    if (Array.isArray(value)) return (value as readonly CellValue[]).map(clean).filter((item) => item !== null)
    const pageId = value && typeof value === 'object' ? (value as { pageId?: string }).pageId : undefined
    return pageId !== undefined && hidden(pageId) ? null : value
  }
  return {
    ...view,
    rows: view.rows
      .filter((row) => row.pageId === null || !hidden(row.pageId))
      .map((row) => ({
        ...row,
        values: Object.fromEntries(Object.entries(row.values).map(([id, value]) => [id, clean(value)])),
      })),
  }
}

interface RenderedPage {
  node: PageNode
  path: PagePath
  view: PageView
}

/**
 * Turns the pages of a site into static files: one HTML file per page, a style sheet, media, redirects for moved
 * pages, a 404 page, sitemap or robots.txt, and the search index. The result loads nothing from other hosts and
 * needs no inline script or style; the build fails if that does not hold.
 */
export async function buildSite(input: SiteInput): Promise<SiteResult> {
  const { site } = input
  const warnings: string[] = []
  const warn = (message: string) => {
    if (!warnings.includes(message)) warnings.push(message)
  }
  const texts = textsFor(site.language)
  const base = basePath(site.baseUrl)
  const origin = new URL(site.baseUrl).origin
  const nodes = buildTree(input.pages, warn)
  const paths = assignPaths(nodes, site)
  const nodeById = new Map(nodes.map((node) => [node.page.id, node]))
  const hrefOf = (node: PageNode) => base + paths.get(node.page.id)!.link
  const listed = nodes.filter((node) => node.listed)

  const usage: Usage = { fileIds: new Set(), anchors: new Set(), diagrams: new Set(), languages: new Set() }
  for (const node of nodes) {
    collectBlocks(node.page.blocks, usage)
    const cover = str(node.page.cover)
    if (cover.startsWith(FILE_PREFIX)) usage.fileIds.add(cover.slice(FILE_PREFIX.length))
  }
  const footerBlocks = site.footerMarkdown ? (markdownToBlocks(site.footerMarkdown) as unknown as Block[]) : []
  collectBlocks(footerBlocks, usage)
  for (const id of [site.logoFileId, site.faviconFileId]) if (id) usage.fileIds.add(id)

  const loaded = await loadFiles(input, usage.fileIds, warn)
  const files: SiteFile[] = [...loaded.files]
  const assetHref = (fileId: string) => {
    const asset = loaded.assets.get(fileId)
    return asset ? { ...asset, href: base + asset.href } : undefined
  }

  const diagrams = new Map<string, string>()
  // Notes on diagrams that could not be drawn; they are given when a page uses the diagram, so they name the page.
  const diagramFailures = new Map<string, string>()
  const diagramSources = [...usage.diagrams].filter((source) => source.trim())
  if (diagramSources.length && input.diagrams) {
    const results = await input.diagrams.render(diagramSources)
    diagramSources.forEach((source, i) => {
      const result = results[i]
      if (result && 'svg' in result && passiveDiagram(result.svg)) diagrams.set(source, result.svg)
      else
        diagramFailures.set(
          source,
          `A diagram could not be drawn and is shown as text${result && 'error' in result ? `: ${result.error}` : ''}.`,
        )
    })
  } else if (diagramSources.length) warn('Diagrams are shown as text: no diagram renderer was configured.')

  const highlighter = await createCodeHighlighter(usage.languages)
  const sheet = new StyleSheet()
  const views = new Map<string, ResolvedDatabaseView>(
    input.databaseViews.map((v) => [`${v.databaseId}/${v.viewId}`, v]),
  )

  /** The page as the one being rendered may name it. The footer (no page) stands on every page, like the start page. */
  const named = (from: PageNode | null, pageId: string): PageNode | undefined => {
    const target = nodeById.get(pageId)
    return target && mayName(from ?? nodes[0] ?? null, target) ? target : undefined
  }
  const context = (node: PageNode | null): RenderContext => {
    const ctx: RenderContext = {
      texts,
      language: site.language,
      pageLink(pageId, blockId) {
        const target = named(node, pageId)
        if (!target) return null
        return hrefOf(target) + (blockId ? `#${blockId}` : '')
      },
      pageTitle: (pageId) => named(node, pageId)?.page.title,
      childPages: () =>
        (node?.children ?? [])
          .filter((child) => mayName(node, child))
          .map((child) => ({ title: child.page.title, icon: child.page.icon, href: hrefOf(child) })),
      file: assetHref,
      databaseView: (databaseId, viewId) => {
        const view = views.get(`${databaseId}/${viewId}`)
        return view && viewFor(view, (pageId) => nodeById.has(pageId) && !named(node, pageId))
      },
      diagram: (source) => {
        const failure = diagramFailures.get(source)
        if (failure) ctx.warn(failure)
        return diagrams.get(source)
      },
      userName: (userId) => input.userNames?.[userId],
      highlight: (code, language) => highlighter.highlight(code, language),
      math: renderMath,
      warn: (message) => warn(node ? `${node.page.title}: ${message}` : message),
      anchors: usage.anchors,
      headings: [],
      usedIds: new Set(['tp-content', 'tp-search', 'tp-navigation', 'tp-nav-toggle', 'tp-toc-title']),
    }
    return ctx
  }

  const rendered: RenderedPage[] = []
  let footer = ''
  try {
    footer = externaliseStyles(renderBlocks(footerBlocks, context(null)), sheet)
    for (const node of nodes) {
      const ctx = context(node)
      let body = renderBlocks(node.page.blocks, ctx)
      const toc = renderToc(ctx.headings, texts.contents)
      body = externaliseStyles(body.replaceAll(TOC_MARKER, toc), sheet)
      const index = listed.indexOf(node)
      rendered.push({
        node,
        path: paths.get(node.page.id)!,
        view: {
          node,
          title: node.page.title,
          icon: node.page.icon,
          canonical: origin + hrefOf(node),
          description: describe(node.page),
          body,
          toc: ctx.headings.length > 1 ? renderToc(ctx.headings, texts.onThisPage) : '',
          math: usesMath(body),
          updatedAt: node.page.updatedAt,
          previous: index > 0 ? listed[index - 1]! : null,
          next: index >= 0 && index < listed.length - 1 ? listed[index + 1]! : null,
          noIndex: !node.listed,
          cover: coverHtml(node.page.cover ?? null, assetHref, (message) => warn(`${node.page.title}: ${message}`)),
        },
      })
    }
  } finally {
    highlighter.dispose()
  }

  const stylesheet = baseCss(site.accentColor) + sheet.css()
  const stylesheetPath = hashed('site', 'css', stylesheet)
  files.push(siteFile(stylesheetPath, stylesheet, 'asset'))
  let mathStylesheet: string | null = null
  if (rendered.some((page) => page.view.math) || usesMath(footer)) {
    const katex = await katexFiles()
    mathStylesheet = hashed('katex', 'css', katex.css)
    files.push(...katex.files, siteFile(mathStylesheet, katex.css, 'asset'))
  }

  const search = input.search !== false && listed.length > 0
  let searchChrome: SiteChrome['search'] = null
  if (search) {
    searchChrome = {
      script: base + hashed('search', 'js', SEARCH_SCRIPT),
      uiScript: UI_SCRIPT_PLACEHOLDER,
      uiStylesheet: UI_STYLE_PLACEHOLDER,
      bundle: `${base}pagefind/`,
    }
    files.push(siteFile(hashed('search', 'js', SEARCH_SCRIPT), SEARCH_SCRIPT, 'asset'))
  }

  const logo = site.logoFileId ? assetHref(site.logoFileId) : undefined
  const favicon = site.faviconFileId ? assetHref(site.faviconFileId) : undefined
  const chrome: SiteChrome = {
    name: site.name,
    language: site.language,
    texts,
    home: base,
    noIndex: site.noIndex,
    stylesheet: base + stylesheetPath,
    mathStylesheet: mathStylesheet ? base + mathStylesheet : null,
    logo: logo ? { href: logo.href, width: logo.width, height: logo.height } : null,
    favicon: favicon ? { href: favicon.href, type: favicon.mimeType } : null,
    search: searchChrome,
    footer,
    href: hrefOf,
    fullNavigation: listed.length <= FULL_NAVIGATION_LIMIT,
    roots: nodes[0] ? [nodes[0], ...nodes[0].children] : [],
  }

  const pageHtml = new Map<string, string>()
  for (const page of rendered) pageHtml.set(page.node.page.id, renderPage(chrome, page.view))
  let notFoundHtml = notFound(chrome)

  // Search: the index is built from the finished pages, which is also what Pagefind expects.
  if (search && searchChrome) {
    const indexFiles = await searchFiles(
      // Pagefind's interface puts the base path in front of these addresses itself.
      rendered
        .filter((page) => page.node.listed)
        .map((page) => ({ url: `/${page.path.link}`, html: pageHtml.get(page.node.page.id)! })),
      site.language,
      warn,
    )
    for (const file of indexFiles) {
      const name = file.path.replace(/\\/g, '/')
      if (name === 'pagefind-ui.js' || name === 'pagefind-ui.css') continue
      if (/^pagefind-(modular|component)-ui|^pagefind-highlight/.test(name)) continue
      files.push(siteFile(`pagefind/${name}`, file.content, 'meta'))
    }
    const ui = indexFiles.find((file) => file.path === 'pagefind-ui.js')
    const uiCss = indexFiles.find((file) => file.path === 'pagefind-ui.css')
    if (!ui || !uiCss) throw new Error('Search index failed: Pagefind did not return its interface files.')
    const uiPath = hashed('pagefind-ui', 'js', ui.content)
    const uiCssPath = hashed('pagefind-ui', 'css', uiCss.content)
    files.push(siteFile(uiPath, ui.content, 'asset'), siteFile(uiCssPath, uiCss.content, 'asset'))
    // The interface paths are only known now. The placeholders sit in the head, before any content, and only the
    // first occurrence is replaced, so the same text in a page stays as it is.
    for (const [id, html] of pageHtml)
      pageHtml.set(
        id,
        html.replace(UI_SCRIPT_PLACEHOLDER, base + uiPath).replace(UI_STYLE_PLACEHOLDER, base + uiCssPath),
      )
    notFoundHtml = notFoundHtml
      .replace(UI_SCRIPT_PLACEHOLDER, base + uiPath)
      .replace(UI_STYLE_PLACEHOLDER, base + uiCssPath)
  }

  for (const page of rendered) files.push(siteFile(page.path.file, pageHtml.get(page.node.page.id)!, 'page'))
  const taken = new Set(files.map((file) => file.path.toLowerCase()))
  files.push(...redirects(rendered, origin, hrefOf, site.language, texts, taken))
  files.push(siteFile('404.html', notFoundHtml, 'page'))
  files.push(...crawlerFiles(site.baseUrl, site.noIndex, listed, hrefOf, origin))

  const problems = checkSelfContained(files, site.baseUrl)
  if (problems.length)
    throw new Error(
      `The site is not self-contained: ${problems
        .slice(0, 5)
        .map((p) => `${p.path}: ${p.problem}`)
        .join('; ')}`,
    )

  files.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return {
    files,
    manifest: Object.fromEntries(files.map((file) => [file.path, file.sha256])),
    pages: rendered.map((page) => ({
      pageId: page.node.page.id,
      path: page.path.file,
      url: origin + hrefOf(page.node),
    })),
    warnings,
  }
}

const KIND_ORDER: Record<SiteFile['kind'], number> = { asset: 0, page: 1, meta: 2 }
const UI_SCRIPT_PLACEHOLDER = '__TP_PAGEFIND_UI_JS__'
const UI_STYLE_PLACEHOLDER = '__TP_PAGEFIND_UI_CSS__'

/** First words of the page for search engines and link previews. */
function describe(page: PublishPage): string {
  for (const block of page.blocks) {
    if (block.type !== 'paragraph') continue
    const text = inlineText(block.content).replace(/\s+/g, ' ').trim()
    if (text) return text.length > 160 ? `${text.slice(0, 157).replace(/\s+\S*$/, '')} …` : text
  }
  return ''
}

/** Old paths of moved pages lead to the new address, unless another page or file lives there now. */
function redirects(
  rendered: RenderedPage[],
  origin: string,
  hrefOf: (node: PageNode) => string,
  language: string,
  texts: ReturnType<typeof textsFor>,
  taken: Set<string>,
): SiteFile[] {
  const files: SiteFile[] = []
  const seen = new Set(taken)
  for (const page of [...rendered].sort((a, b) => (a.node.page.id < b.node.page.id ? -1 : 1))) {
    for (const old of [...page.node.page.previousPaths].reverse()) {
      const path = old.replace(/^\/+/, '')
      if (
        !/\.html$/i.test(path) ||
        isReserved(path) ||
        path.split('/').some((s) => s === '..' || s === '.' || s === '')
      )
        continue
      if (seen.has(path.toLowerCase())) continue
      seen.add(path.toLowerCase())
      files.push(
        siteFile(
          path,
          renderRedirect(language, texts, origin + hrefOf(page.node), page.node.listed ? page.node.page.title : null),
          'page',
        ),
      )
    }
  }
  return files
}

function notFound(chrome: SiteChrome): string {
  const body = `<div class="tp-notfound"><p>${escapeHtml(chrome.texts.notFoundText)}</p><p><a href="${escapeHtml(chrome.home)}">${escapeHtml(chrome.texts.backHome)}</a></p></div>`
  return renderPage(chrome, {
    node: null,
    title: chrome.texts.notFoundTitle,
    icon: null,
    canonical: null,
    description: '',
    body,
    toc: '',
    math: false,
    updatedAt: null,
    previous: null,
    next: null,
    noIndex: true,
  })
}

function crawlerFiles(
  baseUrl: string,
  noIndex: boolean,
  listed: readonly PageNode[],
  hrefOf: (node: PageNode) => string,
  origin: string,
): SiteFile[] {
  if (noIndex) return [siteFile('robots.txt', 'User-agent: *\nDisallow: /\n', 'meta')]
  const xml = (value: string) => escapeHtml(value)
  const urls = listed.map((node) => {
    const date = node.page.updatedAt ? new Date(node.page.updatedAt) : null
    const lastmod = date && !Number.isNaN(date.getTime()) ? `<lastmod>${date.toISOString().slice(0, 10)}</lastmod>` : ''
    return `<url><loc>${xml(origin + hrefOf(node))}</loc>${lastmod}</url>`
  })
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`
  const robots = `User-agent: *\nAllow: /\nSitemap: ${new URL('sitemap.xml', `${baseUrl.replace(/\/$/, '')}/`).href}\n`
  return [siteFile('sitemap.xml', sitemap, 'meta'), siteFile('robots.txt', robots, 'meta')]
}
