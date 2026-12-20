import { fileRef } from '@twigpage/schema'
import { PageCover, type PropertyDefinition, type PropertyValue } from '@twigpage/schema/api'
import { countBlocks, documentText, type ImportBlock } from '../common/blocks.ts'
import { findCredentials } from '../common/credentials.ts'
import { rewriteLinks } from '../common/links.ts'
import { type Problem, ProblemLog } from '../common/problems.ts'
import {
  type Checkpoint,
  type CheckpointStore,
  emptyCounts,
  type ImportCounts,
  type ImportTarget,
  type PageMeta,
  type ProgressUpdate,
  TargetRefusal,
} from '../common/target.ts'
import { cleaningTarget } from '../common/text.ts'
import { convertBlocks, type HostedFile, hostedFiles, TreeLoader } from './blocks.ts'
import { type ApiClient, ApiError, ExpiredLinkError, FileTooLargeError } from './client.ts'
import { normaliseId, parseAddress, sourceUrl } from './ids.ts'
import {
  dateValue,
  optionId,
  type PlanProblem,
  type PropertyPlan,
  planProperties,
  snapshotDefinition,
  snapshotValue,
} from './properties.ts'
import { type ConvertContext, plainText } from './rich-text.ts'
import type { Database, DataSource, FileObject, Icon, Page, Parent, PropertyValueObject, UserRef } from './types.ts'

export interface ImportOptions {
  client: ApiClient
  target: ImportTarget
  checkpoints: CheckpointStore
  /** Page or database ids or addresses. Empty: everything the token can read. */
  roots?: readonly string[]
  signal?: AbortSignal
  onProgress?: (update: ProgressUpdate) => void | Promise<void>
  /** Saves the checkpoint after this many items. */
  checkpointEvery?: number
}

export interface ImportResult {
  counts: ImportCounts
  problems: ReturnType<ProblemLog['summaries']>
}

type Phase = 'structure' | 'databases' | 'content' | 'links' | 'relations' | 'finish' | 'done'
type Kind = 'page' | 'database' | 'container' | 'row'

/** One object of the source and what this run does with it. */
interface Item {
  kind: Kind
  local: string | null
  /** Source parent (page, database or data source id); null for the top of the import. */
  parent: string | null
  editedAt: string
  /** True: this run writes it. False: unchanged since the last import, or changed here (then reported). */
  write: boolean
  /** Data source of a row. */
  dataSource?: string
  title: string
  /** In the trash here: nothing is written into it, and a database gets no rows. */
  trashed?: boolean
  /** Created by this run: it starts empty, so empty content and empty relations need no writing. */
  created?: boolean
}

interface Progress {
  phase: Phase
  items: Record<string, Item>
  /** Source database id → data source that stands for it in views and mentions. */
  databases: Record<string, { dataSource: string; inline: boolean }>
  /** Local property ids by data source and source property id. */
  properties: Record<string, Record<string, string>>
  /** Companion text properties for people without a local account. */
  peopleNames: Record<string, Record<string, string>>
  schemaDone: string[]
  rowsDone: string[]
  /** Rows handled in data sources that are not done yet. */
  rowsSeen: string[]
  contentDone: string[]
  unresolved: string[]
  /** `single` and `role` as the property has them here: the target keeps one link where they ask for it. */
  relations: { page: string; property: string; targets: string[]; single?: boolean; role?: string | null }[]
  relationsDone: number
  defaultTemplates: Record<string, string>
  finished: string[]
  /** Source or local ids of objects a write failed for: they are not marked as imported, so the next run tries again. */
  failed?: string[]
}

const STEPS: Record<Phase, string> = {
  structure: 'Reading the page tree',
  databases: 'Importing databases',
  content: 'Importing page content and files',
  links: 'Converting links',
  relations: 'Linking database rows',
  finish: 'Finishing',
  done: 'Done',
}

/** Failures of single objects in a row after which the run stops: then something general is broken. */
const MAX_FAILURES_IN_ROW = 25

/** Files copied at the same time for one page. */
const FILES_AT_ONCE = 4

const SOURCE_FILE_HOSTS = /(^|\.)(notion\.so|notion\.site|notion\.com|notion-static\.com)$/i

/** Imports everything the token can read (or the given roots) into the target, in passes, and can continue after a stop. */
export async function runImport(options: ImportOptions): Promise<ImportResult> {
  const run = new Run(options, await options.checkpoints.load())
  await run.execute()
  return { counts: run.counts, problems: run.problems.summaries() }
}

class Run {
  readonly client: ApiClient
  readonly target: ImportTarget
  readonly state: Progress
  readonly counts: ImportCounts
  readonly problems: ProblemLog
  readonly #users = new Map<string, Promise<{ id: string | null; name: string }>>()
  readonly #sources = new Map<string, DataSource>()
  readonly #databaseObjects = new Map<string, Database | null>()
  readonly #blockPages = new Map<string, string | null>()
  #sinceSave = 0
  #failuresInRow = 0
  #failedTotal = 0
  #lastSave = Date.now()

  readonly options: ImportOptions

  constructor(options: ImportOptions, checkpoint: Checkpoint | null) {
    this.options = options
    this.client = options.client
    // Every write is cleaned of characters the target's database refuses, here in one place.
    this.target = cleaningTarget(options.target)
    this.target.setReporter?.((problem) => {
      this.problems.add(problem)
    })
    // A finished checkpoint belongs to an earlier run; a new run starts from the beginning.
    const previous = checkpoint?.progress as Progress | undefined
    const saved = previous?.phase === 'done' ? undefined : previous
    if (!saved) checkpoint = null
    this.state = saved ?? {
      phase: 'structure',
      items: {},
      databases: {},
      properties: {},
      peopleNames: {},
      schemaDone: [],
      rowsDone: [],
      rowsSeen: [],
      contentDone: [],
      unresolved: [],
      relations: [],
      relationsDone: 0,
      defaultTemplates: {},
      finished: [],
    }
    this.counts = checkpoint?.counts ?? emptyCounts()
    this.problems = new ProblemLog(checkpoint?.problems)
  }

  async execute(): Promise<void> {
    if (this.state.phase === 'structure') {
      await this.#progress()
      await this.structure()
      await this.#phase('databases')
    }
    // Content can reveal pages and databases the search did not return, so these two passes repeat until done.
    while (this.state.phase === 'databases' || this.state.phase === 'content') {
      if (this.state.phase === 'databases') {
        await this.databases()
        await this.#phase('content')
      }
      await this.content()
      const waiting = this.#dataSources().filter(
        (id) => this.state.items[id]?.local && !this.state.rowsDone.includes(id),
      )
      if (waiting.length) await this.#phase('databases')
      else if (this.#contentQueue().length === 0) await this.#phase('links')
    }
    if (this.state.phase === 'links') {
      await this.links()
      await this.#phase('relations')
    }
    if (this.state.phase === 'relations') {
      await this.relations()
      await this.#phase('finish')
    }
    if (this.state.phase === 'finish') {
      // Not one object worked: that is no partial import but a general failure.
      if (this.#failedTotal > 0 && Object.values(this.counts).every((n) => n === 0)) {
        // The next run starts from the beginning instead of continuing this one.
        this.state.phase = 'done'
        await this.#save()
        throw new Error('Nothing could be imported. The report names the errors.')
      }
      await this.finish()
      await this.#phase('done')
    }
  }

  // Bookkeeping -------------------------------------------------------------------------------------------------------

  #check(): void {
    this.options.signal?.throwIfAborted()
  }

  async #phase(phase: Phase): Promise<void> {
    this.state.phase = phase
    await this.#save()
    await this.#progress()
  }

  async #save(): Promise<void> {
    this.#sinceSave = 0
    this.#lastSave = Date.now()
    await this.options.checkpoints.save({
      version: 1,
      progress: this.state as unknown as Record<string, unknown>,
      counts: this.counts,
      problems: this.problems.state(),
    })
  }

  /** After each item: saves now and then, so that a stop loses little work. */
  async #step(): Promise<void> {
    this.#check()
    this.#sinceSave++
    if (this.#sinceSave >= (this.options.checkpointEvery ?? 25) || Date.now() - this.#lastSave > 10_000) {
      await this.#save()
      await this.#progress()
    }
  }

  async #progress(): Promise<void> {
    await this.options.onProgress?.({
      step: STEPS[this.state.phase],
      counts: { ...this.counts },
      problems: this.problems.summaries(),
    })
  }

  /**
   * Runs the work for one page, row, property or link. Its failure is reported and the run goes on, so that one bad
   * object cannot stop an import of thousands. Stops do go through: an abort, a refused token, and a long series of
   * failures in a row, which means that something general is broken (the target's database, the network).
   */
  async #guard(
    what: string,
    ids: { source: string | null; local: string | null },
    work: () => Promise<void>,
  ): Promise<boolean> {
    try {
      await work()
      this.#failuresInRow = 0
      return true
    } catch (error) {
      if (this.options.signal?.aborted) throw error
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) throw error
      this.#failuresInRow++
      this.#failedTotal++
      const message = error instanceof Error ? error.message : String(error)
      if (this.#failuresInRow >= MAX_FAILURES_IN_ROW)
        throw new Error(`Stopped after ${MAX_FAILURES_IN_ROW} failures in a row. The last: ${message}`, {
          cause: error,
        })
      this.state.failed ??= []
      for (const id of [ids.source, ids.local]) if (id) this.state.failed.push(id)
      await this.problem(
        'item_failed',
        `${what} could not be imported: ${message.slice(0, 300)}`,
        ids.source,
        ids.local,
      )
      return false
    }
  }

  #failed(...ids: (string | null | undefined)[]): boolean {
    return ids.some((id) => id && this.state.failed?.includes(id))
  }

  /** Runs a write that the target may refuse for one object (a rule of its own); that becomes a problem, not a stop. */
  async #refused(pageId: string, write: () => Promise<void>): Promise<boolean> {
    try {
      await write()
      return false
    } catch (error) {
      if (!(error instanceof TargetRefusal)) throw error
      await this.problem('value_refused', error.message, null, pageId)
      return true
    }
  }

  async problem(kind: string, text: string, sourceId: string | null, pageId: string | null = null): Promise<void> {
    const local = pageId ?? (sourceId ? (this.state.items[sourceId]?.local ?? null) : null)
    const problem: Problem = { kind, text, pageId: local, sourceUrl: sourceId ? sourceUrl(sourceId) : null }
    if (this.problems.add(problem)) await this.target.report(problem)
  }

  /** Databases to import into; those in the trash here get nothing. */
  #dataSources(): string[] {
    return Object.entries(this.state.items)
      .filter(([, item]) => item.kind === 'database' && !item.trashed)
      .map(([id]) => id)
  }

  #contentQueue(): string[] {
    const done = new Set(this.state.contentDone)
    return Object.entries(this.state.items)
      .filter(([id, item]) => (item.kind === 'page' || item.kind === 'row') && item.local && !done.has(id))
      .map(([id]) => id)
  }

  /** The local page for a source id: pages, rows, databases by data source or database id. */
  localOf(sourceId: string): string | null {
    const id = normaliseId(sourceId) ?? sourceId
    const item = this.state.items[id]
    if (item?.local) return item.local
    const database = this.state.databases[id]
    if (database) return this.state.items[database.dataSource]?.local ?? null
    return null
  }

  // Pass 1: structure -------------------------------------------------------------------------------------------------

  async structure(): Promise<void> {
    const pages: Page[] = []
    const sources: DataSource[] = []
    const search = this.client.search()
    for (;;) {
      const next = await search.next()
      if (next.done) {
        if (next.value.incomplete)
          await this.problem(
            'search_incomplete',
            'The search of the source stopped early; content discovery fills gaps.',
            null,
          )
        break
      }
      const found = next.value
      if (found.object === 'page' && !found.in_trash) pages.push(found)
      if (found.object === 'data_source' && !found.in_trash) sources.push(found)
      this.#check()
    }
    for (const root of this.options.roots ?? []) await this.#fetchRoot(root, pages, sources)
    await this.#importedEarlier(pages)
    for (const source of sources) this.#sources.set(source.id, source)

    const nodes = new Map<string, Item & { meta: Page | Database | DataSource }>()
    // Rows come with their databases; here they only matter as parents of pages and for the selection of roots.
    const rowParents = new Map<string, string | null>()
    for (const page of pages)
      if (page.parent.type === 'data_source_id' || page.parent.type === 'database_id')
        rowParents.set(page.id, await this.#parentOf(page.parent))
    for (const page of pages) {
      if (rowParents.has(page.id)) continue
      nodes.set(page.id, {
        kind: 'page',
        local: null,
        parent: await this.#parentOf(page.parent),
        editedAt: page.last_edited_time,
        write: true,
        title: pageTitle(page),
        meta: page,
      })
    }
    for (const source of sources) {
      const databaseId = source.parent.type === 'database_id' ? source.parent.database_id : null
      const database = databaseId ? await this.#database(databaseId) : null
      if (!database || !databaseId) {
        await this.problem(
          'database_unavailable',
          `The database of "${plainText(source.title)}" cannot be read.`,
          source.id,
        )
        continue
      }
      const several = database.data_sources.length > 1
      const parent = await this.#parentOf(database.parent)
      if (several && !nodes.has(databaseId)) {
        nodes.set(databaseId, {
          kind: 'container',
          local: null,
          parent,
          editedAt: database.last_edited_time,
          write: true,
          title: plainText(database.title) || 'Untitled database',
          meta: database,
        })
        await this.problem(
          'database_sources',
          `"${plainText(database.title)}" has several data sources; each became its own database below one page.`,
          databaseId,
        )
      }
      this.state.databases[databaseId] ??= { dataSource: source.id, inline: database.is_inline }
      nodes.set(source.id, {
        kind: 'database',
        local: null,
        parent: several ? databaseId : parent,
        editedAt: source.last_edited_time,
        write: true,
        title: plainText(source.title) || plainText(database.title) || 'Untitled database',
        meta: several ? source : database,
      })
      if (plainText(database.description).trim())
        await this.problem(
          'database_description',
          `The description of "${plainText(database.title)}" was left out.`,
          source.id,
        )
    }

    const roots = await this.#rootIds()
    const included = (id: string): boolean => {
      if (!roots) return true
      const seen = new Set<string>()
      for (let at: string | null = id; at && !seen.has(at); at = nodes.get(at)?.parent ?? rowParents.get(at) ?? null) {
        if (roots.has(at)) return true
        seen.add(at)
      }
      return false
    }
    const ordered = topological(nodes)
    for (const [id, node] of ordered) {
      if (!included(id)) continue
      const parentKnown = node.parent !== null && (nodes.has(node.parent) || rowParents.has(node.parent))
      const parent = roots?.has(id) || !parentKnown || !included(node.parent!) ? null : node.parent
      if (!roots?.has(id) && node.parent !== null && !parentKnown)
        await this.problem('parent_not_shared', `"${node.title}" was placed at the top: its parent is not shared.`, id)
      const { meta, ...item } = node
      await this.#guard(`"${node.title}"`, { source: id, local: null }, () =>
        this.#place(id, { ...item, parent }, meta),
      )
      await this.#step()
    }
    // Pages below rows wait for their rows, see `databases`.
  }

  /**
   * Pages of an earlier import that the search did not return, for example ones only found through content then. They
   * are read directly, so that their changes are not missed; pages deleted in the source are reported, not deleted here.
   */
  async #importedEarlier(pages: Page[]): Promise<void> {
    const found = new Set(pages.map((p) => p.id))
    for (const id of await this.target.importedPages()) {
      if (found.has(id) || this.#databaseObjects.has(id)) continue
      let page: Page | null = null
      try {
        page = await this.client.page(id, [])
      } catch (error) {
        if (!(error instanceof ApiError) || ![400, 403, 404].includes(error.status)) throw error
      }
      // Pages for databases with several data sources were imported as pages too.
      if (!page && (await this.#database(id))) continue
      if (!page || page.in_trash) {
        const local = (await this.target.find(id))?.id ?? null
        await this.problem(
          'deleted_in_source',
          'The page was deleted in the source or is no longer shared; it stays here.',
          id,
          local,
        )
        continue
      }
      if (page.parent.type !== 'data_source_id' && page.parent.type !== 'database_id') pages.push(page)
      this.#check()
    }
  }

  async #fetchRoot(root: string, pages: Page[], sources: DataSource[]): Promise<void> {
    const address = parseAddress(root)
    if (!address) {
      await this.problem('root_invalid', `"${root.slice(0, 200)}" is no page or database of the source.`, null)
      return
    }
    const id = address.id
    if (pages.some((p) => p.id === id) || sources.some((s) => s.id === id || databaseOf(s) === id)) return
    for (const attempt of [
      async () => pages.push(await this.client.page(id)),
      async () => {
        const database = await this.client.database(id)
        for (const ref of database.data_sources)
          if (!sources.some((s) => s.id === ref.id)) sources.push(await this.client.dataSource(ref.id))
      },
      async () => sources.push(await this.client.dataSource(id)),
    ]) {
      try {
        await attempt()
        return
      } catch (error) {
        if (!(error instanceof ApiError) || ![400, 404].includes(error.status)) throw error
      }
    }
    await this.problem('root_unavailable', `${root.slice(0, 200)} is not shared with the import.`, id)
  }

  /** Root ids as given, plus the data sources of given databases. Null: no selection. */
  async #rootIds(): Promise<Set<string> | null> {
    if (!this.options.roots?.length) return null
    const out = new Set<string>()
    for (const root of this.options.roots) {
      const address = parseAddress(root)
      if (!address) continue
      out.add(address.id)
      const database = this.state.databases[address.id]
      if (database) {
        const object = this.#databaseObjects.get(address.id)
        if (object && object.data_sources.length === 1) out.add(database.dataSource)
      }
    }
    return out
  }

  async #database(id: string): Promise<Database | null> {
    if (!this.#databaseObjects.has(id)) {
      try {
        this.#databaseObjects.set(id, await this.client.database(id))
      } catch (error) {
        if (!(error instanceof ApiError) || ![400, 403, 404].includes(error.status)) throw error
        this.#databaseObjects.set(id, null)
      }
    }
    return this.#databaseObjects.get(id) ?? null
  }

  /** The source page or data source a parent reference means. Blocks are followed up to their page. */
  async #parentOf(parent: Parent): Promise<string | null> {
    switch (parent.type) {
      case 'workspace':
        return null
      case 'page_id':
        return parent.page_id
      case 'data_source_id':
        return parent.data_source_id
      case 'database_id': {
        const database = await this.#database(parent.database_id)
        return database?.data_sources.length === 1 ? database.data_sources[0]!.id : parent.database_id
      }
      case 'block_id':
        return this.#pageOfBlock(parent.block_id)
    }
  }

  async #pageOfBlock(blockId: string, depth = 0): Promise<string | null> {
    if (this.#blockPages.has(blockId)) return this.#blockPages.get(blockId)!
    let result: string | null = null
    if (depth < 50) {
      try {
        const block = await this.client.block(blockId)
        result = block.parent ? await this.#parentOfBlockParent(block.parent, depth) : null
      } catch (error) {
        if (!(error instanceof ApiError) || ![400, 403, 404].includes(error.status)) throw error
      }
    }
    this.#blockPages.set(blockId, result)
    return result
  }

  async #parentOfBlockParent(parent: Parent, depth: number): Promise<string | null> {
    return parent.type === 'block_id' ? this.#pageOfBlock(parent.block_id, depth + 1) : this.#parentOf(parent)
  }

  /** Creates or finds the local object of an item and decides whether this run writes it. */
  async #place(id: string, item: Item, meta: Page | Database | DataSource): Promise<void> {
    const parentLocal = item.parent ? this.localOf(item.parent) : null
    if (item.parent && !parentLocal) {
      // The parent is a row that does not exist yet, or was left out; try again after the databases.
      this.state.items[id] = { ...item, local: null }
      return
    }
    const existing = await this.target.find(id)
    const local: Item = { ...item, local: existing?.id ?? null }
    if (existing?.inTrash) {
      // Somebody deleted it here; the import neither brings it back nor writes into it.
      this.state.items[id] = { ...local, write: false, trashed: true }
      if (existing.sourceEditedAt !== item.editedAt)
        await this.problem(
          'deleted_here',
          `"${item.title}" is in the trash here. Its changes in the source were not imported.`,
          id,
          existing.id,
        )
      return
    }
    if (existing) {
      const unchanged = existing.sourceEditedAt === item.editedAt
      if (existing.changedLocally && !unchanged) {
        await this.problem(
          'changed_on_both_sides',
          `"${item.title}" was changed here and in the source since the last import. It was not overwritten.`,
          id,
          existing.id,
        )
      }
      local.write = !existing.changedLocally && !unchanged
      if (existing.sourceEditedAt === null) local.write = true
      this.state.items[id] = local
      if (local.write && item.kind !== 'row')
        await this.target.updatePage(existing.id, await this.#meta(id, meta, existing.id))
      if (local.write) this.#count(item.kind)
      return
    }
    const base = {
      sourceId: id,
      sourceUrl: sourceUrl(id),
      parentId: parentLocal,
      ...(await this.#meta(id, meta, null)),
    }
    const icon = base.icon
    const cover = base.cover
    const withoutFiles = {
      ...base,
      icon: icon?.startsWith('pending:') ? null : icon,
      cover: cover?.startsWith('pending:') ? null : cover,
    }
    // Addresses of a database carry its own id, not the id of its data source. A database with several data sources is
    // a page of its own here and needs no alias.
    const aliases = Object.entries(this.state.databases)
      .filter(([databaseId, entry]) => entry.dataSource === id && !this.state.items[databaseId])
      .map(([databaseId]) => databaseId)
    local.local =
      item.kind === 'database'
        ? await this.target.createDatabase({ ...withoutFiles, aliases })
        : await this.target.createPage(withoutFiles)
    local.created = true
    this.state.items[id] = local
    this.#count(item.kind)
    await this.#pageFiles(id, local.local, meta)
  }

  #count(kind: Kind): void {
    if (kind === 'database') this.counts.databases++
    else if (kind === 'row') this.counts.rows++
    else this.counts.pages++
  }

  /** Title, times and people of a page. Icons and covers that are files are stored after the page exists. */
  async #meta(id: string, meta: Page | Database | DataSource, localId: string | null): Promise<PageMeta> {
    const title = (meta.object === 'page' ? pageTitle(meta) : plainText(meta.title)) || ''
    const createdBy = meta.object !== 'data_source' && meta.created_by ? (await this.user(meta.created_by)).id : null
    const updatedBy =
      meta.object !== 'data_source' && meta.last_edited_by ? (await this.user(meta.last_edited_by)).id : null
    const icon = localId ? await this.#icon(id, meta, localId) : iconPlaceholder(meta.icon ?? null)
    const cover = localId ? await this.#cover(id, meta, localId) : coverPlaceholder(meta)
    return {
      title: title.slice(0, 2000),
      icon,
      cover,
      createdAt: meta.created_time,
      createdBy,
      updatedAt: meta.last_edited_time,
      updatedBy,
    }
  }

  async #pageFiles(id: string, localId: string, meta: Page | Database | DataSource): Promise<void> {
    const icon = iconPlaceholder(meta.icon ?? null)
    const cover = coverPlaceholder(meta)
    const change: Partial<PageMeta> = {}
    if (icon?.startsWith('pending:')) change.icon = await this.#icon(id, meta, localId)
    if (cover?.startsWith('pending:')) change.cover = await this.#cover(id, meta, localId)
    if (Object.keys(change).length) await this.target.updatePage(localId, change)
  }

  async #icon(id: string, meta: Page | Database | DataSource, localId: string): Promise<string | null> {
    const icon = meta.icon ?? null
    if (!icon) return null
    switch (icon.type) {
      case 'emoji':
        return icon.emoji
      case 'custom_emoji': {
        const file = await this.#storeFile(
          id,
          localId,
          `icon-${icon.custom_emoji.id}`,
          `${icon.custom_emoji.name}.png`,
          icon.custom_emoji.url,
          async () => {
            const fresh = await this.#refreshMeta(id, meta)
            return fresh?.icon?.type === 'custom_emoji' ? fresh.icon.custom_emoji.url : null
          },
        )
        return file ? fileRef(file) : null
      }
      case 'file':
      case 'external': {
        const url = icon.type === 'file' ? icon.file.url : icon.external.url
        if (icon.type === 'external' && !sourceHosted(url)) {
          await this.problem('icon_external', `An icon from another site was left out: ${url}`, id, localId)
          return null
        }
        const file = await this.#storeFile(id, localId, `icon-${id}`, fileName(url, 'icon'), url, async () => {
          const fresh = await this.#refreshMeta(id, meta)
          return fresh?.icon?.type === 'file' ? fresh.icon.file.url : null
        })
        return file ? fileRef(file) : null
      }
      default:
        await this.problem('icon_unsupported', `An icon of type "${icon.type}" was left out.`, id, localId)
        return null
    }
  }

  async #cover(id: string, meta: Page | Database | DataSource, localId: string): Promise<string | null> {
    const cover = 'cover' in meta ? meta.cover : null
    if (!cover) return null
    const url = cover.type === 'file' ? cover.file.url : cover.type === 'external' ? cover.external.url : null
    if (!url) return null
    if (cover.type === 'external' && !sourceHosted(url)) {
      // Covers may only be https addresses (PageCover); others are dropped, with a note.
      if (!PageCover.safeParse(url).success) {
        await this.problem('external_file', `A cover was left out, its address is not allowed: ${url}`, id, localId)
        return null
      }
      await this.problem('external_file', `A cover stays a link to another site: ${url}`, id, localId)
      return url
    }
    const file = await this.#storeFile(id, localId, `cover-${id}`, fileName(url, 'cover'), url, async () => {
      const fresh = await this.#refreshMeta(id, meta)
      return fresh && 'cover' in fresh && fresh.cover?.type === 'file' ? fresh.cover.file.url : null
    })
    return file ? fileRef(file) : null
  }

  async #refreshMeta(id: string, meta: Page | Database | DataSource): Promise<Page | Database | DataSource | null> {
    if (meta.object === 'page') return this.client.page(id, [])
    if (meta.object === 'database') return this.client.database(meta.id)
    return this.client.dataSource(meta.id)
  }

  // People and files --------------------------------------------------------------------------------------------------

  /** A local person by the email address of the source user; otherwise only the name. */
  user(ref: UserRef): Promise<{ id: string | null; name: string }> {
    let found = this.#users.get(ref.id)
    if (!found) {
      found = (async () => {
        let user = ref
        if (!user.person?.email && user.type !== 'bot' && user.object !== 'group') {
          try {
            user = await this.client.user(ref.id)
          } catch (error) {
            if (!(error instanceof ApiError) || ![400, 403, 404].includes(error.status)) throw error
          }
        }
        const email = user.person?.email ?? null
        const name = user.name || email || (user.type === 'bot' ? 'Integration' : 'Unknown person')
        const id = email ? await this.target.findUser(email) : null
        if (!id)
          await this.problem(
            'person_not_found',
            `${name}: ${email ? 'has no account here' : 'no email address is readable'}; the name is kept as text.`,
            null,
          )
        return { id, name }
      })()
      this.#users.set(ref.id, found)
    }
    return found
  }

  /** Downloads a file once; an expired link is fetched again through `refresh`. Returns the local file id or null. */
  async #storeFile(
    sourceId: string,
    localPage: string,
    fileSourceId: string,
    name: string,
    url: string,
    refresh: () => Promise<string | null>,
  ): Promise<string | null> {
    let link: string | null = url
    for (let attempt = 0; link && attempt < 3; attempt++) {
      this.#check()
      try {
        const { body, mime } = await this.client.download(link)
        const id = await this.target.storeFile(localPage, {
          sourceId: fileSourceId,
          name: name.slice(0, 200) || 'file',
          mime: mime === 'application/octet-stream' ? guessMime(name) : mime,
          body,
        })
        this.counts.files++
        return id
      } catch (error) {
        if (error instanceof FileTooLargeError) {
          await this.problem(
            'file_too_large',
            `"${name}" is larger than allowed and was left out.`,
            sourceId,
            localPage,
          )
          return null
        }
        if (!(error instanceof ExpiredLinkError)) {
          if (this.options.signal?.aborted) throw error
          // The page keeps a placeholder; left unmarked, the next run tries the file again.
          this.state.failed ??= []
          this.state.failed.push(localPage)
          await this.problem(
            'file_failed',
            `"${name}" could not be downloaded: ${(error as Error).message}`,
            sourceId,
            localPage,
          )
          return null
        }
        link = await refresh()
      }
    }
    await this.problem('file_failed', `"${name}" could not be downloaded: the link expired.`, sourceId, localPage)
    return null
  }

  // Pass 2: databases -------------------------------------------------------------------------------------------------

  async databases(): Promise<void> {
    const ids = this.#dataSources().filter((id) => this.state.items[id]?.local)
    const sources: DataSource[] = []
    for (const id of ids) {
      let source = this.#sources.get(id)
      if (!source) {
        source = await this.client.dataSource(id)
        this.#sources.set(id, source)
      }
      sources.push(source)
    }
    const planProblems: PlanProblem[] = []
    const plans = planProperties(
      sources,
      (id) => !!this.state.items[id]?.local && !this.state.items[id]?.trashed,
      planProblems,
    )
    for (const p of planProblems) await this.problem(p.kind, p.text, p.dataSourceId)

    for (const source of sources) {
      if (this.state.schemaDone.includes(source.id)) continue
      await this.#schema(source, plans)
      this.state.schemaDone.push(source.id)
      await this.#step()
    }
    for (const source of sources) await this.#rollups(source, plans)
    for (const source of sources) {
      if (this.state.rowsDone.includes(source.id)) continue
      await this.#rows(source, plans.get(source.id)!)
      this.state.rowsDone.push(source.id)
      this.state.rowsSeen = []
      await this.#save()
    }
    await this.#placeWaiting()
  }

  /** Pages whose parent did not exist when they were first seen, such as pages below rows. */
  async #placeWaiting(): Promise<void> {
    for (let progress = true; progress; ) {
      progress = false
      for (const [id, item] of Object.entries(this.state.items)) {
        if (item.local || item.kind === 'row' || !item.parent || !this.localOf(item.parent) || this.#failed(id))
          continue
        await this.#guard(`"${item.title}"`, { source: id, local: null }, async () => {
          const meta = item.kind === 'database' ? await this.client.dataSource(id) : await this.client.page(id, [])
          await this.#place(id, item, meta)
        })
        progress = true
      }
    }
  }

  #propertyIds(dataSource: string): Record<string, string> {
    this.state.properties[dataSource] ??= {}
    return this.state.properties[dataSource]
  }

  async #schema(source: DataSource, plans: Map<string, PropertyPlan[]>): Promise<void> {
    const databaseId = this.state.items[source.id]!.local!
    const ids = this.#propertyIds(source.id)
    await this.#dateSettings(source, plans.get(source.id)!)
    for (const plan of plans.get(source.id)!) {
      this.#check()
      await this.#guard(`The property "${plan.name}"`, { source: source.id, local: databaseId }, () =>
        this.#saveSchemaProperty(databaseId, ids, plan, plans),
      )
    }
  }

  async #saveSchemaProperty(
    databaseId: string,
    ids: Record<string, string>,
    plan: PropertyPlan,
    plans: Map<string, PropertyPlan[]>,
  ): Promise<void> {
    if (plan.kind === 'native') {
      ids[plan.source.id] = (
        await this.target.saveProperty(databaseId, {
          sourceId: plan.source.id,
          name: plan.name,
          description: plan.source.description ?? null,
          definition: plan.definition!,
        })
      ).id
    } else if (plan.kind === 'relation') {
      const relatedLocal = this.state.items[plan.relatedDataSourceId!]!.local!
      const definition = plan.definition as Extract<PropertyDefinition, { type: 'relation' }>
      const other = plan.inverseSourceId
        ? plans.get(plan.relatedDataSourceId!)?.find((p) => p.source.id === plan.inverseSourceId)
        : undefined
      const saved = await this.target.saveProperty(databaseId, {
        sourceId: plan.source.id,
        name: plan.name,
        description: plan.source.description ?? null,
        definition: { type: 'relation', config: { ...definition.config, databaseId: relatedLocal } },
        ...(other ? { inverse: { sourceId: other.source.id, name: other.name } } : {}),
      })
      ids[plan.source.id] = saved.id
      if (other && saved.inverseId) this.#propertyIds(plan.relatedDataSourceId!)[other.source.id] = saved.inverseId
    }
  }

  async #rollups(source: DataSource, plans: Map<string, PropertyPlan[]>): Promise<void> {
    const databaseId = this.state.items[source.id]!.local!
    const ids = this.#propertyIds(source.id)
    for (const plan of plans.get(source.id)!) {
      if (plan.kind !== 'rollup' || ids[plan.source.id]) continue
      await this.#guard(`The property "${plan.name}"`, { source: source.id, local: databaseId }, async () => {
        const config = plan.source['rollup'] as Record<string, string>
        const relation = plans
          .get(source.id)!
          .find(
            (p) => p.source.id === config['relation_property_id'] || p.source.name === config['relation_property_name'],
          )!
        const relatedSource =
          relation.kind === 'relation'
            ? relation.relatedDataSourceId!
            : String(((relation.source['relation'] ?? {}) as Record<string, unknown>)['data_source_id'])
        const target = plans
          .get(relatedSource)!
          .find(
            (p) => p.source.id === config['rollup_property_id'] || p.source.name === config['rollup_property_name'],
          )!
        const definition = plan.definition as Extract<PropertyDefinition, { type: 'rollup' }>
        ids[plan.source.id] = (
          await this.target.saveProperty(databaseId, {
            sourceId: plan.source.id,
            name: plan.name,
            description: plan.source.description ?? null,
            definition: {
              type: 'rollup',
              config: {
                ...definition.config,
                relationId: ids[relation.source.id]!,
                propertyId: target.kind === 'title' ? 'title' : this.#propertyIds(relatedSource)[target.source.id]!,
              },
            },
          })
        ).id
      })
    }
  }

  /** Whether dates have times and ends can only be seen in the values, so those are read before the schema is saved. */
  async #dateSettings(source: DataSource, plans: PropertyPlan[]): Promise<void> {
    const dates = plans.filter((p) => p.kind === 'native' && p.definition?.type === 'date')
    if (!dates.length) return
    const rows = await this.#queryAll(
      source,
      dates.map((p) => p.source.id),
    )
    for (const plan of dates) {
      const values = rows.map(
        (row) => propertyValue(row, plan)?.['date'] as { start: string; end: string | null } | null,
      )
      plan.definition = {
        type: 'date',
        config: { withTime: values.some((d) => d?.start.includes('T')), withEnd: values.some((d) => !!d?.end) },
      }
    }
  }

  /** All rows of a data source. The API returns at most 10,000 per query, so larger ones are read in windows. */
  async #queryAll(
    source: DataSource,
    propertyIds = Object.values(source.properties).map((p) => p.id),
  ): Promise<Page[]> {
    const rows = new Map<string, Page>()
    let after: string | null = null
    for (;;) {
      const body = {
        sorts: [{ timestamp: 'created_time', direction: 'ascending' }],
        ...(after ? { filter: { timestamp: 'created_time', created_time: { on_or_after: after } } } : {}),
      }
      const iterator = this.client.query(source.id, propertyIds, body)
      let incomplete = false
      let added = 0
      for (;;) {
        const next = await iterator.next()
        if (next.done) {
          incomplete = next.value.incomplete
          break
        }
        if (!rows.has(next.value.id)) added++
        rows.set(next.value.id, next.value)
        after = next.value.created_time
        this.#check()
      }
      if (!incomplete || added === 0) break
    }
    return [...rows.values()]
  }

  async #rows(source: DataSource, plans: PropertyPlan[]): Promise<void> {
    const databaseId = this.state.items[source.id]!.local!
    const rows = await this.#queryAll(source)
    const templates = await this.#templates(source)
    const all = [
      ...rows.map((page) => ({ page, template: false })),
      ...templates.map((t) => ({ page: t.page, template: true })),
    ]
    const ids = this.#propertyIds(source.id)

    // Snapshots and date settings depend on the values, so they are saved once all rows are read.
    const snapshots = new Map<string, PropertyDefinition>()
    for (const plan of plans) {
      const values = all.map(({ page }) => propertyValue(page, plan))
      if (plan.kind === 'snapshot') {
        const definition = snapshotDefinition(plan, values)
        snapshots.set(plan.source.id, definition)
        await this.#guard(`The property "${plan.name}"`, { source: source.id, local: databaseId }, async () => {
          ids[plan.source.id] = (
            await this.target.saveProperty(databaseId, {
              sourceId: plan.source.id,
              name: plan.name,
              description: plan.reason ? `Imported values: ${plan.reason}`.slice(0, 2000) : null,
              definition,
            })
          ).id
        })
      }
    }

    const seen = new Set(this.state.rowsSeen)
    for (const { page, template } of all) {
      if (seen.has(page.id)) continue
      await this.#guard(
        `The row "${pageTitle(page)}"`,
        { source: page.id, local: this.state.items[page.id]?.local ?? null },
        () => this.#row(source, databaseId, page, template, plans, snapshots),
      )
      this.state.rowsSeen.push(page.id)
      await this.#step()
    }
    if (templates.length) {
      const preferred = templates.find((t) => t.isDefault)
      const local = preferred ? this.state.items[preferred.page.id]?.local : null
      if (local) this.state.defaultTemplates[databaseId] = local
    }
  }

  async #templates(source: DataSource): Promise<{ page: Page; isDefault: boolean }[]> {
    let list: Awaited<ReturnType<ApiClient['templates']>>
    try {
      list = await this.client.templates(source.id)
    } catch (error) {
      if (!(error instanceof ApiError) || ![400, 403, 404].includes(error.status)) throw error
      await this.problem(
        'templates_unavailable',
        `The templates of "${plainText(source.title)}" cannot be read.`,
        source.id,
      )
      return []
    }
    const propertyIds = Object.values(source.properties).map((p) => p.id)
    const out: { page: Page; isDefault: boolean }[] = []
    for (const template of list)
      out.push({ page: await this.client.page(template.id, propertyIds), isDefault: template.is_default })
    return out
  }

  async #row(
    source: DataSource,
    databaseId: string,
    page: Page,
    template: boolean,
    plans: PropertyPlan[],
    snapshots: Map<string, PropertyDefinition>,
  ): Promise<void> {
    const title = pageTitle(page)
    const known = this.state.items[page.id]
    const item: Item = {
      kind: 'row',
      local: known?.local ?? null,
      parent: source.id,
      editedAt: page.last_edited_time,
      write: true,
      dataSource: source.id,
      title,
    }
    const existing = item.local
      ? { id: item.local, sourceEditedAt: null, changedLocally: false }
      : await this.target.find(page.id)
    if (existing) {
      item.local = existing.id
      if (!known) {
        const unchanged = existing.sourceEditedAt === page.last_edited_time
        if (existing.changedLocally && !unchanged)
          await this.problem(
            'changed_on_both_sides',
            `"${title}" was changed here and in the source since the last import. It was not overwritten.`,
            page.id,
            existing.id,
          )
        item.write = existing.sourceEditedAt === null || (!existing.changedLocally && !unchanged)
      } else {
        item.write = known.write
      }
    }
    this.state.items[page.id] = item
    if (!item.write) return
    const uniqueId = plans.find((p) => p.source.type === 'unique_id')
    const number = uniqueId
      ? (propertyValue(page, uniqueId)?.['unique_id'] as { number: number | null } | null)?.number
      : null
    if (!item.local) {
      const meta = await this.#meta(page.id, page, null)
      item.local = await this.target.createRow(databaseId, {
        sourceId: page.id,
        sourceUrl: sourceUrl(page.id),
        parentId: databaseId,
        ...meta,
        icon: meta.icon?.startsWith('pending:') ? null : meta.icon,
        cover: meta.cover?.startsWith('pending:') ? null : meta.cover,
        template,
        rowNumber: number ?? null,
      })
      item.created = true
      this.state.items[page.id] = item
      await this.#pageFiles(page.id, item.local, page)
    } else {
      await this.target.updatePage(item.local, await this.#meta(page.id, page, item.local))
    }
    this.counts.rows++
    await this.#values(source, page, item.local, plans, snapshots)
  }

  async #values(
    source: DataSource,
    page: Page,
    local: string,
    plans: PropertyPlan[],
    snapshots: Map<string, PropertyDefinition>,
  ): Promise<void> {
    const ids = this.#propertyIds(source.id)
    const values: Record<string, PropertyValue> = {}
    for (const plan of plans) {
      const raw = await this.#fullValue(page, plan)
      const id = ids[plan.source.id]
      switch (plan.kind) {
        case 'native': {
          if (!id || !plan.definition) break
          const converted = await this.#nativeValue(source, page, local, plan, raw)
          if (converted !== undefined) values[id] = converted
          break
        }
        case 'snapshot': {
          const definition = snapshots.get(plan.source.id)
          if (id && definition) values[id] = snapshotValue(definition, raw)
          break
        }
        case 'relation': {
          const targets = ((raw?.['relation'] as { id: string }[] | undefined) ?? []).map((r) => r.id)
          const config = plan.definition?.type === 'relation' ? plan.definition.config : null
          if (id)
            this.state.relations.push({
              page: local,
              property: id,
              targets,
              single: config?.single ?? false,
              role: config?.role ?? null,
            })
          break
        }
        case 'verification':
          await this.#verification(local, raw)
          break
      }
    }
    if (Object.keys(values).length) await this.#refused(local, () => this.target.setValues(local, values))
    await this.#scan(
      page.id,
      local,
      Object.values(values)
        .filter((v): v is string => typeof v === 'string')
        .join('\n'),
    )
  }

  /** The complete value: lists of more than 25 links or people are read item by item. */
  async #fullValue(page: Page, plan: PropertyPlan): Promise<PropertyValueObject | undefined> {
    const value = propertyValue(page, plan)
    if (!value) return value
    const truncated =
      (value.type === 'relation' && value['has_more'] === true) ||
      (value.type === 'people' && Array.isArray(value['people']) && (value['people'] as unknown[]).length >= 25)
    if (!truncated) return value
    const items: unknown[] = []
    for await (const item of this.client.propertyItems(page.id, plan.source.id)) items.push(item[value.type])
    return { ...value, [value.type]: items, has_more: false }
  }

  async #nativeValue(
    source: DataSource,
    page: Page,
    local: string,
    plan: PropertyPlan,
    raw: PropertyValueObject | undefined,
  ): Promise<PropertyValue | undefined> {
    const definition = plan.definition!
    const inner = raw?.[raw.type]
    switch (definition.type) {
      case 'text':
        return plainText(inner as never) || null
      case 'number':
        return typeof inner === 'number' ? inner : null
      case 'checkbox':
        return inner === true
      case 'url':
      case 'email':
      case 'phone':
        return typeof inner === 'string' && inner ? inner : null
      case 'select':
      case 'status': {
        const option = inner as { id?: string; name?: string } | null
        if (!option) return null
        const id = optionId(plan.source.id, option)
        if (definition.config.options.some((o) => o.id === id)) return id
        return this.#missingOption(plan, option.name, local, page)
      }
      case 'multi_select': {
        const list = (inner as { id?: string; name?: string }[] | null) ?? []
        const known: string[] = []
        for (const option of list) {
          const id = optionId(plan.source.id, option)
          if (definition.config.options.some((o) => o.id === id)) known.push(id)
          else await this.#missingOption(plan, option.name, local, page)
        }
        return known
      }
      case 'date': {
        const date = inner as { start: string; end: string | null; time_zone?: string | null } | null
        if (date?.time_zone)
          await this.problem(
            'date_time_zone',
            `A date in the zone ${date.time_zone} was kept without its zone.`,
            page.id,
            local,
          )
        return dateValue(date)
      }
      case 'person':
        return this.#people(source, local, plan, (inner as UserRef[] | null) ?? [])
      case 'files':
        return this.#files(page, local, plan, (inner as FileObject[] | null) ?? [])
      default:
        // Computed here: created and edited time and person, unique ids, rollups.
        return undefined
    }
  }

  async #missingOption(plan: PropertyPlan, name: string | undefined, local: string, page: Page): Promise<null> {
    await this.problem(
      'option_missing',
      `"${plan.name}": the option "${name ?? ''}" is not defined in the database.`,
      page.id,
      local,
    )
    return null
  }

  async #people(source: DataSource, local: string, plan: PropertyPlan, people: UserRef[]): Promise<string[]> {
    const ids: string[] = []
    const names: string[] = []
    for (const person of people) {
      if (person.object === 'group') {
        names.push(person.name ?? 'Group')
        continue
      }
      const user = await this.user(person)
      if (user.id) ids.push(user.id)
      else names.push(user.name)
    }
    if (names.length) {
      const companion = await this.#peopleNames(source, plan)
      await this.target.setValues(local, { [companion]: names.join(', ') })
    }
    return [...new Set(ids)]
  }

  /** A text property next to a people property, for people without an account here. Created when first needed. */
  async #peopleNames(source: DataSource, plan: PropertyPlan): Promise<string> {
    this.state.peopleNames[source.id] ??= {}
    const known = this.state.peopleNames[source.id]![plan.source.id]
    if (known) return known
    const databaseId = this.state.items[source.id]!.local!
    const saved = await this.target.saveProperty(databaseId, {
      sourceId: `${plan.source.id}:names`,
      name: `${plan.name} (names)`.slice(0, 200),
      description: `People of "${plan.name}" without an account here, as text.`.slice(0, 2000),
      definition: { type: 'text', config: {} },
    })
    this.state.peopleNames[source.id]![plan.source.id] = saved.id
    return saved.id
  }

  async #files(page: Page, local: string, plan: PropertyPlan, files: FileObject[]): Promise<string[]> {
    const ids: string[] = []
    for (const [index, file] of files.entries()) {
      if (file.type !== 'file') {
        const url = file.type === 'external' ? file.external.url : ''
        await this.problem(
          'external_file',
          `"${plan.name}": a link to another site was left out of the files: ${url}`,
          page.id,
          local,
        )
        continue
      }
      const name = file.name || fileName(file.file.url, 'file')
      const id = await this.#storeFile(
        page.id,
        local,
        `${page.id}:${plan.source.id}:${index}`,
        name,
        file.file.url,
        async () => {
          const fresh = await this.client.page(page.id, [plan.source.id])
          const list = (fresh.properties[plan.source.name] ??
            Object.values(fresh.properties).find((p) => p.id === plan.source.id))?.['files'] as FileObject[] | undefined
          const again = list?.[index]
          return again?.type === 'file' ? again.file.url : null
        },
      )
      if (id) ids.push(id)
    }
    return ids
  }

  async #verification(local: string, raw: PropertyValueObject | undefined): Promise<void> {
    const v = raw?.['verification'] as
      | {
          state: 'verified' | 'unverified' | 'expired'
          verified_by: UserRef | null
          date: { start: string; end: string | null } | null
        }
      | null
      | undefined
    if (!v) return
    const verifiedBy = v.verified_by ? (await this.user(v.verified_by)).id : null
    await this.target.setVerification(local, {
      state: v.state,
      verifiedBy,
      verifiedAt: v.date?.start ?? null,
      expiresAt: v.date?.end ?? null,
    })
  }

  // Pass 3: content ---------------------------------------------------------------------------------------------------

  async content(): Promise<void> {
    for (const id of this.#contentQueue()) {
      const item = this.state.items[id]!
      if (item.write)
        await this.#guard(`The content of "${item.title}"`, { source: id, local: item.local }, () =>
          this.#page(id, item),
        )
      this.state.contentDone.push(id)
      await this.#step()
    }
  }

  async #page(id: string, item: Item): Promise<void> {
    const local = item.local!
    const loader = new TreeLoader(this.client)
    const tree = await loader.load(id)
    const discovered: string[] = []
    const { context, flush } = this.#context(id, local)
    // Child pages found in the content but not in the search are added now, so that links to them work.
    for (const block of flatten(tree)) {
      if ((block.type === 'child_page' || block.type === 'child_database') && !this.localOf(block.id)) {
        await this.#discover(block.id, block.type, id)
      }
      if (block.type === 'child_page' || block.type === 'child_database') discovered.push(block.id)
    }
    const refetch = (blockId: string) => this.client.block(blockId)
    await this.#copyFiles(hostedFiles(tree, refetch), context)
    const blocks = await convertBlocks(tree, context, refetch)
    await flush()
    // Most rows have no content; writing nothing into a page created a moment ago would only cost time.
    if (blocks.length || !item.created) await this.target.writeContent(local, blocks)
    this.counts.blocks += countBlocks(blocks)
    const own = discovered
      .map((child) => this.#itemOf(child))
      .filter((child) => child?.local && child.parent && this.localOf(child.parent) === local)
      .map((child) => child!.local!)
    if (own.length) await this.target.arrangeChildren(local, own)
    await this.#scan(id, local, `${item.title}\n${documentText(blocks)}`)
  }

  /**
   * Copies the files of a page a few at a time: one after another, a page with many pictures spends most of its time
   * waiting for single downloads and uploads. The context keeps the results for the conversion.
   */
  async #copyFiles(files: HostedFile[], context: ConvertContext): Promise<void> {
    let next = 0
    const worker = async () => {
      while (next < files.length) {
        const file = files[next++]!
        await context.file(file.blockId, file.name, file.url, file.refresh)
      }
    }
    await Promise.all(Array.from({ length: Math.min(FILES_AT_ONCE, files.length) }, worker))
  }

  /** The item of a page, or of a database by its database id. */
  #itemOf(sourceId: string): Item | undefined {
    const id = normaliseId(sourceId) ?? sourceId
    const database = this.state.databases[id]
    return this.state.items[id] ?? (database ? this.state.items[database.dataSource] : undefined)
  }

  async #discover(id: string, type: string, parentSource: string): Promise<void> {
    try {
      if (type === 'child_page') {
        const page = await this.client.page(id, [])
        if (page.in_trash) return
        await this.#place(
          id,
          {
            kind: 'page',
            local: null,
            parent: parentSource,
            editedAt: page.last_edited_time,
            write: true,
            title: pageTitle(page),
          },
          page,
        )
        return
      }
      const database = await this.client.database(id)
      this.#databaseObjects.set(id, database)
      const first = database.data_sources[0]
      if (!first) return
      this.state.databases[id] = { dataSource: first.id, inline: database.is_inline }
      const several = database.data_sources.length > 1
      if (several)
        await this.#place(
          id,
          {
            kind: 'container',
            local: null,
            parent: parentSource,
            editedAt: database.last_edited_time,
            write: true,
            title: plainText(database.title),
          },
          database,
        )
      for (const ref of database.data_sources) {
        const source = await this.client.dataSource(ref.id)
        this.#sources.set(source.id, source)
        await this.#place(
          source.id,
          {
            kind: 'database',
            local: null,
            parent: several ? id : parentSource,
            editedAt: source.last_edited_time,
            write: true,
            title: plainText(source.title) || plainText(database.title),
          },
          several ? source : database,
        )
      }
    } catch (error) {
      if (!(error instanceof ApiError) || ![400, 403, 404].includes(error.status)) throw error
    }
  }

  #context(sourceId: string, local: string): { context: ConvertContext; flush: () => Promise<void> } {
    const problems: [string, string][] = []
    const files = new Map<string, Promise<string | null>>()
    const context: ConvertContext = {
      page: (id) => this.localOf(id),
      database: (id) => {
        const database = this.state.databases[normaliseId(id) ?? id]
        const databaseId = database ? this.state.items[database.dataSource]?.local : null
        return database && databaseId ? { databaseId, inline: database.inline } : null
      },
      user: (ref) => this.user(ref),
      file: (fileSourceId, name, url, refresh) => {
        // A file is copied once per page, even if a synced block shows it twice or the copy ran ahead.
        let copy = files.get(fileSourceId)
        if (!copy) {
          copy = this.#storeFile(sourceId, local, fileSourceId, name, url, refresh)
          files.set(fileSourceId, copy)
        }
        return copy
      },
      problem: (kind, text) => {
        problems.push([kind, text])
      },
      unresolved: () => {
        if (!this.state.unresolved.includes(local)) this.state.unresolved.push(local)
      },
    }
    const flush = async () => {
      for (const [kind, text] of problems.splice(0)) await this.problem(kind, text, sourceId, local)
    }
    return { context, flush }
  }

  async #scan(sourceId: string, local: string, text: string): Promise<void> {
    for (const kind of findCredentials(text))
      await this.problem(
        'suspected_credential',
        `Possible ${kind} on this page. Please check it and remove it.`,
        sourceId,
        local,
      )
  }

  // Pass 4: links and relations ---------------------------------------------------------------------------------------

  async links(): Promise<void> {
    for (const local of this.state.unresolved) {
      await this.#guard('The links of a page', { source: null, local }, async () => {
        const blocks = await this.target.readContent(local)
        const missing = new Set<string>()
        const changed = rewriteLinks(blocks, (href) => {
          const address = parseAddress(href)
          if (!address) return null
          const target = this.localOf(address.id)
          if (!target) {
            missing.add(href)
            return null
          }
          return { pageId: target, blockId: address.blockId }
        })
        if (changed) await this.target.writeContent(local, blocks)
        for (const href of missing)
          await this.problem(
            'link_outside_import',
            `A link points to a page that is not imported: ${href}`,
            null,
            local,
          )
      })
      await this.#step()
    }
    this.state.unresolved = []
  }

  async relations(): Promise<void> {
    const list = this.state.relations
    // Sub-items have one parent here: a row listed under two parents stays with the first.
    const parentOf = new Map<string, string>()
    const created = new Set(Object.values(this.state.items).flatMap((item) => (item.created ? [item.local!] : [])))
    for (let i = 0; i < this.state.relationsDone; i++) {
      const done = list[i]!
      if (done.role === 'children')
        for (const target of done.targets)
          if (!parentOf.has(`${done.property} ${target}`)) parentOf.set(`${done.property} ${target}`, done.page)
    }
    for (let i = this.state.relationsDone; i < list.length; i++) {
      const { page, property, targets, single, role } = list[i]!
      let locals: string[] = []
      for (const target of targets) {
        const local = this.state.items[target]?.local
        if (!local || this.state.items[target]?.kind !== 'row') {
          // A row that failed in this run comes in the next one; then this link has to be written again.
          if (this.#failed(target)) this.state.failed!.push(page)
          await this.problem(
            'relation_target_missing',
            `A related row is not imported: ${sourceUrl(target)}`,
            null,
            page,
          )
          continue
        }
        const key = `${property} ${target}`
        if (role === 'children' && parentOf.has(key) && parentOf.get(key) !== page) {
          await this.problem(
            'relation_shortened',
            `A sub-item has several parents in the source; here it keeps one: ${sourceUrl(target)}`,
            null,
            page,
          )
          continue
        }
        if (role === 'children') parentOf.set(key, page)
        locals.push(local)
      }
      if (single && locals.length > 1) {
        await this.problem(
          'relation_shortened',
          `The relation holds one row here; ${locals.length - 1} further links were left out.`,
          null,
          page,
        )
        locals = locals.slice(0, 1)
      }
      if (!locals.length && created.has(page)) {
        // A row created by this run has no links yet.
        this.state.relationsDone = i + 1
        await this.#step()
        continue
      }
      const written = await this.#guard('The links of a row', { source: null, local: page }, async () => {
        if (await this.#refused(page, () => this.target.setRelations(page, property, locals))) locals = []
      })
      if (written) this.counts.relations += locals.length
      this.state.relationsDone = i + 1
      await this.#step()
    }
  }

  async finish(): Promise<void> {
    for (const [databaseId, templateId] of Object.entries(this.state.defaultTemplates))
      await this.#guard('The default template', { source: null, local: databaseId }, () =>
        this.target.setDefaultTemplate(databaseId, templateId),
      )
    const done = new Set(this.state.finished)
    for (const [id, item] of Object.entries(this.state.items)) {
      // Objects with a failure stay unmarked, so that the next run writes them again. A failed property concerns
      // every row of its database.
      if (!item.local || !item.write || done.has(id) || this.#failed(id, item.local, item.dataSource)) continue
      await this.#guard(`"${item.title}"`, { source: id, local: item.local }, () =>
        this.target.markImported(item.local!, item.editedAt),
      )
      this.state.finished.push(id)
      await this.#step()
    }
    for (const [id, item] of Object.entries(this.state.items))
      if (!item.local && item.kind !== 'row')
        await this.problem('page_not_placed', `"${item.title}" could not be placed: its parent is not imported.`, id)
  }
}

// Helpers -------------------------------------------------------------------------------------------------------------

function pageTitle(page: Page): string {
  const title = Object.values(page.properties ?? {}).find((p) => p.type === 'title')
  return plainText((title?.['title'] as never) ?? []) || ''
}

function databaseOf(source: DataSource): string | null {
  return source.parent.type === 'database_id' ? source.parent.database_id : null
}

function propertyValue(page: Page, plan: PropertyPlan): PropertyValueObject | undefined {
  return page.properties[plan.source.name] ?? Object.values(page.properties).find((p) => p.id === plan.source.id)
}

/** Parents before children; nodes in loops or below missing parents come last, in the order of the search. */
function topological<T extends { parent: string | null }>(nodes: Map<string, T>): [string, T][] {
  const out: [string, T][] = []
  const placed = new Set<string>()
  const visit = (id: string, path: Set<string>) => {
    if (placed.has(id) || path.has(id)) return
    const node = nodes.get(id)
    if (!node) return
    path.add(id)
    if (node.parent && nodes.has(node.parent)) visit(node.parent, path)
    placed.add(id)
    out.push([id, node])
  }
  for (const id of nodes.keys()) visit(id, new Set())
  return out
}

function* flatten<T extends { children?: T[] }>(blocks: readonly T[]): Generator<T> {
  for (const block of blocks) {
    yield block
    if (block.children) yield* flatten(block.children)
  }
}

/** Marks icons and covers that are files: they are stored once the page exists. */
function iconPlaceholder(icon: Icon | null): string | null {
  if (!icon) return null
  if (icon.type === 'emoji') return icon.emoji
  return 'pending:icon'
}

function coverPlaceholder(meta: Page | Database | DataSource): string | null {
  return 'cover' in meta && meta.cover ? 'pending:cover' : null
}

function sourceHosted(url: string): boolean {
  try {
    return SOURCE_FILE_HOSTS.test(new URL(url).hostname)
  } catch {
    return false
  }
}

function fileName(url: string, fallback: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || fallback) || fallback
  } catch {
    return fallback
  }
}

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  txt: 'text/plain',
  csv: 'text/csv',
  zip: 'application/zip',
}

function guessMime(name: string): string {
  return MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'
}

export type { ImportBlock }
