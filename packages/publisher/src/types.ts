import type { PublishSite } from '@twigpage/schema/api'

/**
 * Everything the publisher needs comes in through these types. The package knows nothing about the server: the caller
 * resolves permissions, leaves out what must not be published and hands over plain data.
 */

/** Site settings, as stored for a publishing site. */
export type SiteSettings = Pick<
  PublishSite,
  | 'name'
  | 'baseUrl'
  | 'language'
  | 'logoFileId'
  | 'faviconFileId'
  | 'accentColor'
  | 'footerMarkdown'
  | 'filePattern'
  | 'linkPattern'
  | 'noIndex'
>

/** A block as stored by the editor (`TwigpageBlock`). Kept loose here: the renderer checks every field it reads. */
export interface Block {
  id?: string
  type: string
  props?: Record<string, unknown>
  content?: unknown
  children?: Block[]
}

export interface PublishPage {
  id: string
  /** Parent page; null for the root of the site. Children keep the order of the `pages` array. */
  parentId: string | null
  title: string
  /** Emoji shown before the title, or null. */
  icon: string | null
  /**
   * Cover above the title: `gradient:<n>` (one of the editor's built-in gradients) or `tp-file:<id>`. Addresses on
   * other hosts are left out, because a published site loads nothing from elsewhere.
   */
  cover?: string | null
  /** Id in the system the page was imported from, for `{sourceId}` in path patterns. */
  sourceId: string | null
  /** Published, but in no navigation, search index, sitemap or child list. Its descendants are link-only too. */
  linkOnly: boolean
  blocks: readonly Block[]
  /** ISO time of the last change, shown on the page and used in the sitemap. */
  updatedAt: string | null
  /** File paths the page had in earlier runs, oldest first. They become redirects to the current path. */
  previousPaths: readonly string[]
}

/** A value in a database view cell, already turned into what a reader sees. */
export type CellValue =
  | string
  | number
  | boolean
  | null
  | { text: string; color?: string; pageId?: string; href?: string }
  | readonly CellValue[]

export interface ResolvedDatabaseView {
  databaseId: string
  viewId: string
  title: string
  /** Visible columns in order. The first column is the title of the row. */
  columns: readonly { id: string; name: string; internal?: boolean }[]
  rows: readonly { pageId: string | null; title: string; values: Readonly<Record<string, CellValue>> }[]
}

export interface FileInfo {
  name: string
  mimeType: string
  size: number
  /** Pixel size of images, when known. */
  width?: number | null
  height?: number | null
  /**
   * sha256 (hex) of the content, when the caller knows it. Together with the pixel size of images it lets the build
   * leave the content unread: it is loaded only if the file has to be uploaded.
   */
  sha256?: string | null
}

/** Reads stored files. Only files referenced by published pages are requested. */
export interface FileLoader {
  info(fileId: string): Promise<FileInfo | null>
  read(fileId: string): Promise<Uint8Array>
}

/** File path → sha256 (hex) of its content, as uploaded by the last successful run. */
export type Manifest = Record<string, string>

/** Turns Mermaid sources into SVG at export time. See `createMermaidRenderer`. */
export interface DiagramRenderer {
  render(sources: readonly string[]): Promise<({ svg: string } | { error: string })[]>
}

export interface SiteInput {
  site: SiteSettings
  /** The root page and everything below it that may be published. */
  pages: readonly PublishPage[]
  databaseViews: readonly ResolvedDatabaseView[]
  files: FileLoader
  /** Names shown for user mentions in the content. Missing names show as "@…". */
  userNames?: Readonly<Record<string, string>>
  previousManifest: Manifest | null
  /** Without a renderer, diagrams are shown as their source code. */
  diagrams?: DiagramRenderer | null
  /** Builds the full-text search index. Default true; tests may switch it off for speed. */
  search?: boolean
}

export interface SiteFile {
  path: string
  /** Null for a stored file whose checksum was known: `load` reads it, and only an upload calls that. */
  content: Uint8Array | null
  /** The stored file behind a file below `media/`. */
  fileId?: string
  load?: () => Promise<Uint8Array>
  sha256: string
  /** Upload order: assets and media first, then pages, then navigation and search data. */
  kind: 'asset' | 'page' | 'meta'
}

export interface SiteResult {
  files: SiteFile[]
  manifest: Manifest
  /** Current path and public address of every published page. */
  pages: { pageId: string; path: string; url: string }[]
  /** Pages or blocks left out, with the reason. */
  warnings: string[]
}
