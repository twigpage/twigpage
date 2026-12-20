import type { Block, PublishPage, ResolvedDatabaseView, SiteSettings } from '@twigpage/publisher'
import { sql } from 'kysely'
import type { AppContext } from '../core/context.ts'
import type { Db } from '../db/index.ts'
import { publishedReader } from '../permissions/index.ts'
import { type PageTarget, pageTarget, siteLink } from './links.ts'
import { type SiteRow, siteSettings } from './sites.ts'
import { resolveView, type ViewContext } from './views.ts'

/** Everything a run publishes, read in one consistent state. */
export interface Collected {
  settings: SiteSettings
  /** Access root of the start page: only pages that share it are published. */
  accessRoot: string
  pages: PublishPage[]
  /** Ids of all published pages, link-only ones included. */
  pageIds: Set<string>
  databaseViews: ResolvedDatabaseView[]
  userNames: Record<string, string>
  warnings: string[]
}

/** The start page is not there for anybody at the moment, so nothing of the site may stay public. */
export interface Withdrawn {
  withdrawn: string
}

interface TreeRow {
  id: string
  parent_id: string | null
  position: string
  title: string
  icon: string | null
  cover: string | null
  kind: 'page' | 'database'
  link_only: boolean
  source_id: string | null
  updated_at: Date
}

/**
 * Shown instead of a mention of a page that is not published, or that is link-only. It says nothing about the page,
 * not even its title, and also not which of the two it is.
 */
const HIDDEN_PAGE: Record<string, string> = {
  en: 'a page that is not published',
  de: 'eine nicht veröffentlichte Seite',
}
const TITLE_COLUMN: Record<string, string> = { en: 'Name', de: 'Name' }
const textFor = (texts: Record<string, string>, language: string) =>
  texts[language.slice(0, 2).toLowerCase()] ?? texts['en']!

/**
 * The start page and everything below it, without the trash, templates, and pages with their own permissions (with
 * everything below them). The access root of the start page is the reference: when the start page has grants of its
 * own, that is the start page itself.
 */
async function loadTree(
  db: Db,
  rootId: string,
): Promise<{ rows: TreeRow[]; accessRoot: string; restricted: number } | Withdrawn> {
  const root = await db
    .selectFrom('pages')
    .innerJoin('spaces', 'spaces.id', 'pages.space_id')
    .select([
      'pages.id',
      'pages.access_root',
      'pages.deleted_at',
      'pages.is_template',
      'spaces.deleted_at as space_deleted_at',
    ])
    .where('pages.id', '=', rootId)
    .executeTakeFirst()
  if (!root) return { withdrawn: 'The start page of the site no longer exists.' }
  if (root.space_deleted_at) return { withdrawn: 'The space of the start page has been deleted.' }
  if (root.deleted_at) return { withdrawn: 'The start page of the site is in the trash.' }
  if (root.is_template) return { withdrawn: 'The start page of the site is a template.' }
  const { rows } = await sql<TreeRow>`
    with recursive tree as (
      select p.id, 0 as depth from pages p where p.id = ${rootId}::uuid
      union all
      select c.id, tree.depth + 1 from pages c join tree on c.parent_id = tree.id
      where c.deleted_at is null and not c.is_template and c.access_root = ${root.access_root}::uuid and tree.depth < 1000
    )
    select p.id, p.parent_id, p.position, p.title, p.icon, p.cover, p.kind, p.link_only, p.source_id,
      greatest(p.updated_at, coalesce(d.updated_at, p.updated_at)) as updated_at
    from tree join pages p on p.id = tree.id left join page_docs d on d.page_id = p.id
    order by tree.depth, p.position collate "C", p.id`.execute(db)
  const ids = rows.map((row) => row.id)
  const { rows: left } = await sql<{ n: number }>`
    select count(*)::int as n from pages c where c.parent_id = any(${ids}::uuid[])
      and c.deleted_at is null and not c.is_template and c.access_root <> ${root.access_root}::uuid`.execute(db)
  return { rows, accessRoot: root.access_root, restricted: left[0]?.n ?? 0 }
}

/** Runs `task` for every item, a few at a time. */
async function eachLimited<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await task(items[next++]!)
    }),
  )
}

/**
 * Which pages may be named where. A link-only page (with everything below it) counts like a page that is not
 * published, except on the pages of its own link-only part of the tree, which may refer to each other.
 */
class Parts {
  readonly #listed = new Set<string>()
  /** Topmost link-only page above a page, or the page itself. */
  readonly #part = new Map<string, string>()
  readonly #named = new Map<string | null, ReadonlySet<string>>()

  /** `rows` has parents before their children. */
  constructor(rows: readonly TreeRow[]) {
    for (const row of rows) {
      const part = (row.parent_id && this.#part.get(row.parent_id)) || (row.link_only ? row.id : null)
      if (part) this.#part.set(row.id, part)
      else this.#listed.add(row.id)
    }
  }

  /** The link-only part a page lies in, or null for an ordinary page. */
  of(pageId: string): string | null {
    return this.#part.get(pageId) ?? null
  }

  /** Whether title and address of `target` may appear on `from`. False for pages that are not published. */
  mayName(from: string, target: string): boolean {
    return this.#listed.has(target) || (this.#part.has(target) && this.of(target) === this.of(from))
  }

  /** All pages that may be named in the given part, or on ordinary pages (null). */
  namedIn(part: string | null): ReadonlySet<string> {
    let named = this.#named.get(part)
    if (!named) {
      named = new Set([...this.#listed, ...[...this.#part].flatMap(([id, own]) => (own === part ? [id] : []))])
      this.#named.set(part, named)
    }
    return named
  }
}

interface Cleaning {
  /** Whether the page being cleaned may name this page. */
  mayName: (pageId: string) => boolean
  /** The page of this wiki an address points to. */
  target: (address: string) => PageTarget | null
  hiddenText: string
  userIds: Set<string>
  views: { databaseId: string; viewId: string }[]
  warn: (message: string) => void
}

type Inline = { type?: string; href?: unknown; content?: unknown; props?: Record<string, unknown>; text?: unknown }

const plainText = (content: unknown): string =>
  Array.isArray(content) ? content.map((item) => String((item as Inline | null)?.text ?? '')).join('') : ''

/**
 * Mentions of pages that must not be named become neutral text; links to them lose their target. Other links to pages
 * get the form the publisher understands, whatever form the author used.
 */
function cleanInline(content: unknown, cleaning: Cleaning): unknown {
  if (!content || typeof content !== 'object') return content
  if (!Array.isArray(content)) {
    const table = content as { rows?: { cells?: unknown[] }[] }
    if (!Array.isArray(table.rows)) return content
    return {
      ...table,
      rows: table.rows.map((row) => ({
        ...row,
        cells: (row.cells ?? []).map((cell) =>
          cell && typeof cell === 'object' && !Array.isArray(cell) && 'content' in cell
            ? { ...cell, content: cleanInline((cell as { content: unknown }).content, cleaning) }
            : cleanInline(cell, cleaning),
        ),
      })),
    }
  }
  const out: unknown[] = []
  for (const raw of content as unknown[]) {
    const item = raw as Inline
    if (!item || typeof item !== 'object') {
      out.push(raw)
      continue
    }
    if (item.type === 'pageMention') {
      const pageId = typeof item.props?.['pageId'] === 'string' ? item.props['pageId'] : ''
      out.push(cleaning.mayName(pageId) ? item : hiddenMention(cleaning))
      continue
    }
    if (item.type === 'link') {
      const target = typeof item.href === 'string' ? cleaning.target(item.href) : null
      if (!target) {
        out.push({ ...item, content: cleanInline(item.content, cleaning) })
        continue
      }
      const named = cleaning.mayName(target.pageId)
      if (/^https?:\/\/\S+$/i.test(plainText(item.content))) {
        // The text of the link is an address itself, as after pasting it: an address inside the wiki helps no reader.
        const props = { pageId: target.pageId, blockId: target.blockId ?? '' }
        out.push(named ? { type: 'pageMention', props } : hiddenMention(cleaning))
        continue
      }
      const inner = cleanInline(item.content, cleaning)
      if (named) out.push({ ...item, href: siteLink(target), content: inner })
      else if (Array.isArray(inner)) out.push(...inner)
      continue
    }
    if (item.type === 'userMention' && typeof item.props?.['userId'] === 'string')
      cleaning.userIds.add(item.props['userId'])
    out.push(item)
  }
  return out
}

const hiddenMention = (cleaning: Cleaning) => ({ type: 'text', text: cleaning.hiddenText, styles: {} })

function cleanBlocks(blocks: readonly Block[], cleaning: Cleaning, title: string): Block[] {
  const out: Block[] = []
  for (const block of blocks) {
    if (block.type === 'databaseView') {
      const databaseId = String(block.props?.['databaseId'] ?? '')
      const viewId = String(block.props?.['viewId'] ?? '')
      if (!cleaning.mayName(databaseId)) {
        cleaning.warn(`${title}: Left out a database view of a database that is not published or is link-only.`)
        continue
      }
      cleaning.views.push({ databaseId, viewId })
    }
    if (block.type === 'bookmark') {
      const target = typeof block.props?.['url'] === 'string' ? cleaning.target(block.props['url']) : null
      if (target) {
        // A card shows the title of the page, so for a page that must not be named nothing of it may stay.
        const card = cleaning.mayName(target.pageId)
          ? { ...block, props: { ...block.props, url: siteLink(target) } }
          : { type: 'paragraph', content: [hiddenMention(cleaning)] }
        out.push({ ...card, children: cleanBlocks(block.children ?? [], cleaning, title) })
        continue
      }
    }
    const isCode = block.type === 'codeBlock' || block.type === 'mermaid' || block.type === 'math'
    out.push({
      ...block,
      ...(block.content !== undefined && !isCode ? { content: cleanInline(block.content, cleaning) } : {}),
      ...(block.children ? { children: cleanBlocks(block.children, cleaning, title) } : {}),
    })
  }
  return out
}

/** Blocks that a page shows on the site. A database page without a view of itself shows its first view. */
function withOwnView(row: TreeRow, blocks: Block[], firstView: Map<string, string>): Block[] {
  if (row.kind !== 'database') return blocks
  const viewId = firstView.get(row.id)
  const shown = JSON.stringify(blocks).includes(`"databaseId":"${row.id}"`)
  if (!viewId || shown) return blocks
  return [{ type: 'databaseView', props: { databaseId: row.id, viewId }, children: [] }, ...blocks]
}

/**
 * Reads the site in one state: tree, properties and views in a repeatable read transaction, page content through
 * `ctx.docs` (which includes changes of open editors). Leaves out everything that must not be published.
 */
export async function collect(ctx: AppContext, site: SiteRow): Promise<Collected | Withdrawn> {
  const settings = siteSettings(site)
  const warnings: string[] = []
  const warn = (message: string) => {
    if (!warnings.includes(message)) warnings.push(message)
  }
  return ctx.db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const tree = await loadTree(trx, site.root_page_id)
      if ('withdrawn' in tree) return tree
      if (tree.restricted > 0)
        warn(`Left out ${tree.restricted} page(s) with their own permissions, together with everything below them.`)
      const pageIds = new Set(tree.rows.map((row) => row.id))
      const byId = new Map(tree.rows.map((row) => [row.id, row]))
      const parts = new Parts(tree.rows)

      const databaseIds = tree.rows.filter((row) => row.kind === 'database').map((row) => row.id)
      const firstView = new Map<string, string>()
      if (databaseIds.length) {
        const views = await trx
          .selectFrom('views')
          .select(['id', 'database_id'])
          .where('database_id', 'in', databaseIds)
          .orderBy(sql`position collate "C"`)
          .orderBy('id')
          .execute()
        for (const view of views) if (!firstView.has(view.database_id)) firstView.set(view.database_id, view.id)
      }

      const cleaning: Omit<Cleaning, 'mayName'> = {
        target: (address) => pageTarget(address, ctx.config.PUBLIC_URL),
        hiddenText: textFor(HIDDEN_PAGE, settings.language),
        userIds: new Set(),
        views: [],
        warn,
      }
      const blocks = new Map<string, Block[]>()
      await eachLimited(tree.rows, 8, async (row) => {
        const content = (await ctx.docs.blocks(row.id)) as unknown as Block[]
        const own: Cleaning = { ...cleaning, mayName: (pageId) => parts.mayName(row.id, pageId) }
        blocks.set(row.id, cleanBlocks(withOwnView(row, content, firstView), own, row.title || 'Untitled'))
      })

      const pathRows = await trx
        .selectFrom('publish_paths')
        .select(['page_id', 'path', 'current'])
        .where('site_id', '=', site.id)
        .orderBy('current')
        .orderBy('created_at')
        .execute()
      const previous = new Map<string, string[]>()
      for (const row of pathRows) {
        if (!pageIds.has(row.page_id)) continue
        const list = previous.get(row.page_id) ?? []
        list.push(row.path)
        previous.set(row.page_id, list)
      }

      const names = new Map<string, string | null>()
      const userName = async (id: string): Promise<string | null> => {
        if (!names.has(id)) {
          const user = await trx.selectFrom('users').select('name').where('id', '=', id).executeTakeFirst()
          names.set(id, user?.name ?? null)
        }
        return names.get(id) ?? null
      }
      const shared = {
        ctx,
        db: trx,
        titles: new Map(tree.rows.map((row) => [row.id, row.title])),
        userName,
        warn,
        target: cleaning.target,
        hiddenText: cleaning.hiddenText,
        properties: new Map(),
        titleColumn: textFor(TITLE_COLUMN, settings.language),
      }
      // A view is the same wherever it stands: it names the pages that the page of its database may name. The reader
      // is limited to them too, so that rollups do not give away titles or numbers of the others.
      const contexts = new Map<string | null, ViewContext>()
      const contextOf = (databaseId: string): ViewContext => {
        const part = parts.of(databaseId)
        let found = contexts.get(part)
        if (!found) {
          const named = parts.namedIn(part)
          found = { ...shared, reader: publishedReader(tree.accessRoot, named), named, fileNames: new Map() }
          contexts.set(part, found)
        }
        return found
      }
      const databaseViews: ResolvedDatabaseView[] = []
      const resolved = new Set<string>()
      for (const { databaseId, viewId } of cleaning.views) {
        const key = `${databaseId}/${viewId}`
        if (resolved.has(key)) continue
        resolved.add(key)
        const view = await resolveView(contextOf(databaseId), databaseId, viewId, byId.get(databaseId)?.title ?? '')
        if (view) databaseViews.push(view)
      }

      const userNames: Record<string, string> = {}
      for (const id of cleaning.userIds) {
        const name = await userName(id)
        if (name) userNames[id] = name
      }

      const pages: PublishPage[] = tree.rows.map((row) => ({
        id: row.id,
        parentId: row.id === site.root_page_id ? null : row.parent_id,
        title: row.title,
        // Uploaded icons are files of the page, not emoji: they are not shown.
        icon: row.icon && !row.icon.startsWith('tp-file:') ? row.icon : null,
        // Gradients and uploaded images; the publisher leaves out images on other hosts.
        cover: row.cover,
        sourceId: row.source_id,
        linkOnly: row.link_only,
        blocks: blocks.get(row.id) ?? [],
        updatedAt: row.updated_at.toISOString(),
        previousPaths: previous.get(row.id) ?? [],
      }))
      return { settings, accessRoot: tree.accessRoot, pages, pageIds, databaseViews, userNames, warnings }
    })
}
