import type { BlockOperation, ContentFormat, EditResult, PageContent, VersionKind } from '@twigpage/schema/api'
import { pageSegment } from '@twigpage/schema/api'
import type { TwigpageBlock, TwigpagePartialBlock } from '@twigpage/schema/editor'
import { type Actor, systemActor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { AppError, badRequest, notFound } from '../core/errors.ts'
import { isUuid } from '../core/ids.ts'
import { chunks } from '../core/lists.ts'
import type { DocContent, DocService, PreparedDoc } from '../core/services.ts'
import type { Tx } from '../core/transaction.ts'
import { requirePage, visible } from '../permissions/index.ts'
import type { EditAnswer, EditedText } from './answer.ts'
import { Connections } from './connections.ts'
import { LiveDocs } from './live.ts'
import { WorkerPool } from './pool.ts'
import { insertDocs, loadStored, writeDerived } from './store.ts'
import { type ChangeSize, DERIVE_VERSION, type Derived, type Names, noNames } from './tasks.ts'
import {
  changedByPeople,
  changedSinceVersion,
  clearAuthors,
  insertVersion,
  latestVersion,
  pagesDueForVersion,
  requireVersion,
  type Snapshot,
  versionActor,
} from './versions.ts'
import { fileIds, mapFiles, type References } from './ydoc.ts'

/** Agent edits that replace or delete more than this share of a page's blocks keep a version of the state before. */
const LARGE_AGENT_CHANGE = 1 / 3
const SHUTDOWN_FLUSH_MS = 10_000
/** Small documents that one run of a worker builds. */
const PREPARED_TOGETHER = 250

/** Everything of the docs module, shared by the service and the routes. */
export class Docs implements DocService {
  readonly ctx: AppContext
  readonly pool: WorkerPool
  readonly live: LiveDocs
  readonly connections: Connections
  /**
   * Text that agents wrote, by open document and block, as a fingerprint. While a block still has that text, nothing a
   * person wrote can be lost with it: what it replaced was checked then (see `#needsVersion`).
   */
  readonly #byAgents = new WeakMap<object, Map<string, string>>()
  #closing = false

  constructor(ctx: AppContext) {
    this.ctx = ctx
    this.pool = new WorkerPool(ctx.log, { telemetry: ctx.telemetry })
    this.connections = new Connections(ctx)
    this.live = new LiveDocs(ctx, this.pool, this.connections, [this.connections.extension()])
    this.connections.bind(this.live)
  }

  // Reading -------------------------------------------------------------------------------------------------------------

  async #current(pageId: string): Promise<Snapshot> {
    const snapshot = await this.live.current(pageId)
    if (!snapshot) throw notFound()
    return snapshot
  }

  async blocks(pageId: string): Promise<TwigpageBlock[]> {
    const { state } = await this.#current(pageId)
    const { blocks } = await this.pool.run({ kind: 'blocks', state })
    return blocks
  }

  async markdownNotes(
    actor: Actor,
    texts: readonly string[],
    inline: readonly string[] = [],
  ): Promise<{ notes: string[]; deadLinks: string[] }> {
    if (texts.length + inline.length === 0) return { notes: [], deadLinks: [] }
    const { notes, pages } = await this.pool.run({ kind: 'notes', texts: [...texts], inline: [...inline] })
    // Pages that do not exist and pages the actor may not see are missing from the same query alike.
    const ids = [...new Set(pages.filter(isUuid).map((id) => id.toLowerCase()))]
    const found = ids.length
      ? await this.ctx.db
          .selectFrom('pages')
          .select('id')
          .where('id', 'in', ids)
          .where('deleted_at', 'is', null)
          .where(visible(actor))
          .execute()
      : []
    const open = new Set(found.map(({ id }) => id))
    return { notes, deadLinks: pages.filter((id) => !open.has(id.toLowerCase())) }
  }

  async read(actor: Actor, pageId: string, format: ContentFormat, section?: string): Promise<PageContent> {
    const { page } = await requirePage(this.ctx.db, actor, pageId, 'view')
    const { state } = await this.#current(pageId)
    return this.render(actor, pageId, page.title, state, format, section)
  }

  /** Content of a state in the requested format. Names are looked up with the reader's permissions. */
  async render(
    actor: Actor,
    pageId: string,
    title: string,
    state: Uint8Array,
    format: ContentFormat,
    section?: string,
  ): Promise<PageContent> {
    const { blocks, refs } = await this.pool.run({ kind: 'blocks', state, section })
    if (format === 'json') return { pageId, title, format, json: blocks }
    const names = await this.#names(actor, pageId, refs)
    const rendered = await this.pool.run({ kind: 'render', blocks, format, names })
    return { pageId, title, format, ...rendered }
  }

  async #names(actor: Actor, pageId: string, refs: References): Promise<Names> {
    const names = noNames()
    const base = this.ctx.config.PUBLIC_URL
    const pageIds = [...new Set([...refs.pages, ...refs.databases])]
    if (pageIds.length > 0) {
      const pages = await this.ctx.db
        .selectFrom('pages')
        .select(['id', 'title'])
        .where('id', 'in', pageIds)
        .where('deleted_at', 'is', null)
        .where(visible(actor))
        .execute()
      for (const page of pages) {
        const entry = { title: page.title, url: `${base}/p/${pageSegment(page.id, page.title)}` }
        if (refs.pages.includes(page.id)) names.pages[page.id] = entry
        if (refs.databases.includes(page.id)) names.databases[page.id] = entry
      }
    }
    if (refs.users.length > 0) {
      const users = await this.ctx.db.selectFrom('users').select(['id', 'name']).where('id', 'in', refs.users).execute()
      for (const user of users) names.users[user.id] = user.name
    }
    if (refs.files.length > 0) {
      const files = await this.ctx.db
        .selectFrom('files')
        .select(['id', 'name'])
        .where('id', 'in', refs.files)
        .where('page_id', '=', pageId)
        .execute()
      for (const file of files)
        names.files[file.id] = {
          name: file.name,
          url: `${base}/api/v1/files/${file.id}/${encodeURIComponent(file.name)}`,
        }
    }
    return names
  }

  // Creating ------------------------------------------------------------------------------------------------------------

  async #derive(state: Uint8Array, pageId: string): Promise<Derived | null> {
    try {
      return await this.pool.run({ kind: 'derive', state })
    } catch (error) {
      this.ctx.log.error({ err: error, pageId }, 'Deriving search text failed')
      return null
    }
  }

  async prepare(contents: readonly DocContent[]): Promise<PreparedDoc[]> {
    const docs: PreparedDoc[] = []
    // One part after the other, so that the other workers stay free for people who type.
    for (const part of chunks(contents, PREPARED_TOGETHER)) {
      const built = await this.pool.run({
        kind: 'create',
        documents: part.map(({ blocks, markdown }) => ({
          ...(blocks ? { blocks: [...blocks] } : {}),
          ...(markdown !== undefined ? { markdown } : {}),
        })),
      })
      for (const { problem, ...doc } of built) {
        if (problem) this.ctx.log.error({ problem }, 'Deriving search text failed')
        docs.push(doc)
      }
    }
    return docs
  }

  async createPrepared(tx: Tx, docs: readonly { pageId: string; doc: PreparedDoc }[]): Promise<void> {
    await insertDocs(tx, docs)
  }

  async create(tx: Tx, pageId: string, content: DocContent): Promise<void> {
    if (content.blocks !== undefined && content.markdown !== undefined)
      throw badRequest('Give either blocks or Markdown, not both.')
    const state = await this.pool.run({
      kind: 'build',
      ...(content.markdown !== undefined ? { markdown: content.markdown } : { blocks: [...(content.blocks ?? [])] }),
    })
    await insertDocs(tx, [{ pageId, doc: { state, derived: await this.#derive(state, pageId) } }])
  }

  // Changing ------------------------------------------------------------------------------------------------------------

  async edit(actor: Actor, pageId: string, operations: readonly BlockOperation[]): Promise<EditResult> {
    await requirePage(this.ctx.db, actor, pageId, 'edit')
    const show = async (answer: EditAnswer, refs: References): Promise<EditResult> => {
      const names = await this.#names(actor, pageId, refs)
      const shown = await this.pool.run({ kind: 'answer', answer, names })
      const { shortened, removed, moved, unchanged } = answer
      return { pageId, ...shown, shortened, removed, moved, unchanged }
    }
    return this.live.exclusive([pageId], async () => {
      const { result, text } = await this.live.change(
        pageId,
        actor,
        async (state) => {
          const output = await this.pool.run({
            kind: 'edit',
            state,
            operations: [...operations],
            open: this.connections.isEdited(pageId),
          })
          if (output.refusal) {
            const names = await this.#names(actor, pageId, output.refs)
            const { message, details } = await this.pool.run({ kind: 'refusal', refusal: output.refusal, names })
            throw new AppError('stale_block', message, details)
          }
          return {
            update: output.update,
            result: { result: await show(output.answer, output.refs), text: output.text, answer: output.answer },
            version: () => this.#versionBeforeAgent(actor, pageId, output),
          }
        },
        // People typed into the page meanwhile: the answer shows the blocks as stored, with checksums that fit.
        async (stored, done) => {
          const { answer, refs } = await this.pool.run({ kind: 'restate', state: stored, answer: done.answer })
          return { ...done, result: await show(answer, refs) }
        },
      )
      if (actor.agent) this.#rememberAgentText(pageId, text)
      return result
    })
  }

  /** An agent's change gets a version of the state before if the rule asks for it. */
  async #versionBeforeAgent(actor: Actor, pageId: string, change: ChangeSize): Promise<VersionKind | null> {
    return actor.agent && (await this.#needsVersion(pageId, change)) ? 'before_agent' : null
  }

  /**
   * Rule: a version before an agent's edit when the edit overwrites or removes text that a person may have written and
   * that the latest version does not have, or when it replaces or removes more than a third of the page. What only adds
   * or moves something or changes how it looks needs none, and neither does a page that is as the latest version has it.
   *
   * The cheap questions come first. The latest version is only opened when a person changed the page after it and the
   * text in question was not written by an agent.
   */
  async #needsVersion(pageId: string, { totalBefore, removed, text }: ChangeSize): Promise<boolean> {
    const isLarge = totalBefore > 0 && removed / totalBefore > LARGE_AGENT_CHANGE
    const byAgents = this.#agentText(pageId)
    const lost = text.lost.filter(({ id, hash }) => byAgents?.get(id) !== hash)
    if (!isLarge && lost.length === 0) return false
    await this.live.flush(pageId)
    if (!(await changedSinceVersion(this.ctx.db, pageId))) return false
    if (isLarge) return true
    if (!(await changedByPeople(this.ctx.db, pageId))) return false
    const version = await latestVersion(this.ctx.db, pageId)
    return version === null || !(await this.pool.run({ kind: 'holds', state: version, texts: lost }))
  }

  #agentText(pageId: string): Map<string, string> | undefined {
    const document = this.live.open(pageId)
    return document && this.#byAgents.get(document)
  }

  #rememberAgentText(pageId: string, { rewritten }: EditedText): void {
    // Without people on the page the document is closed again, and nobody's typing asks for versions.
    const document = this.live.open(pageId)
    if (!document) return
    const known = this.#byAgents.get(document) ?? new Map<string, string>()
    this.#byAgents.set(document, known)
    for (const { id, hash, based } of rewritten) {
      // Text that was only extended still holds what was there before, perhaps by a person.
      if (based === null || known.get(id) === based) known.set(id, hash)
      else known.delete(id)
    }
  }

  async replaceAll(
    actor: Actor,
    pageId: string,
    blocks: readonly TwigpagePartialBlock[],
    versionBefore: VersionKind | null,
  ): Promise<void> {
    await requirePage(this.ctx.db, actor, pageId, 'edit')
    await this.live.exclusive([pageId], async () => {
      await this.live.change(pageId, actor, async (state) => ({
        update: await this.pool.run({ kind: 'replaceAll', state, blocks: [...blocks] }),
        result: undefined,
        version: async () => versionBefore,
      }))
    })
  }

  async moveBlocks(actor: Actor, fromPageId: string, blockIds: readonly string[], toPageId: string): Promise<void> {
    if (fromPageId.toLowerCase() === toPageId.toLowerCase()) throw badRequest('Source and target page are the same.')
    await requirePage(this.ctx.db, actor, fromPageId, 'edit')
    await requirePage(this.ctx.db, actor, toPageId, 'edit')
    const copies = new Map<string, string>()
    await this.live.exclusive([fromPageId, toPageId], () =>
      this.live.changeTogether([fromPageId, toPageId], actor, async ([source, target]) => {
        const extracted = await this.pool.run({ kind: 'extract', state: source!, blockIds: [...blockIds] })
        const blocks = await this.#copyFiles(actor, extracted.blocks, toPageId, copies)
        const appended = await this.pool.run({ kind: 'append', state: target!, blocks })
        return {
          updates: [extracted.update, appended],
          // The target only gets something new, so it needs no version.
          versions: async () => [await this.#versionBeforeAgent(actor, fromPageId, extracted), null],
        }
      }),
    )
  }

  /**
   * Files used by moved blocks belong to the source page; the target page gets its own copies. `copies` has those made
   * so far, in case the move has to be computed again.
   */
  async #copyFiles(
    actor: Actor,
    blocks: TwigpageBlock[],
    toPageId: string,
    copies: Map<string, string>,
  ): Promise<TwigpageBlock[]> {
    const missing = fileIds(blocks).filter((id) => !copies.has(id))
    try {
      if (missing.length > 0)
        for (const [from, to] of await this.ctx.files.copyTo(actor, missing, toPageId)) copies.set(from, to)
      return copies.size > 0 ? mapFiles(blocks, copies) : blocks
    } catch (error) {
      // Until the files module offers copies, the blocks keep pointing to the files of the source page.
      if (error instanceof Error && error.message.endsWith('is not implemented yet')) {
        this.ctx.log.warn({ toPageId }, 'Files of moved blocks were not copied: the files service is not available')
        return blocks
      }
      throw error
    }
  }

  async markComment(
    pageId: string,
    threadId: string,
    blockId: string,
    passage: { text: string; occurrence: number },
  ): Promise<string | null> {
    return this.live.exclusive([pageId], () =>
      this.live.change(pageId, systemActor('Comments'), async (state) => {
        const marked = await this.pool.run({ kind: 'mark', state, threadId, blockId, passage })
        return { update: marked?.update ?? null, result: marked?.text ?? null }
      }),
    )
  }

  async unmarkComment(pageId: string, threadId: string): Promise<void> {
    await this.live.exclusive([pageId], () =>
      this.live.change(pageId, systemActor('Comments'), async (state) => ({
        update: await this.pool.run({ kind: 'unmark', state, threadId }),
        result: undefined,
      })),
    )
  }

  // Versions ------------------------------------------------------------------------------------------------------------

  async saveVersion(tx: Tx, pageId: string, kind: VersionKind, name: string | null): Promise<string> {
    return insertVersion(tx, pageId, await this.#current(pageId), kind, name)
  }

  /** Saves a version of the newest content in its own transaction. */
  async saveVersionNow(pageId: string, kind: VersionKind, name: string | null, actor: Actor): Promise<string> {
    const snapshot = await this.live.newest(pageId)
    if (!snapshot) throw notFound()
    return this.ctx.transaction(actor, (tx) => insertVersion(tx, pageId, snapshot, kind, name))
  }

  async restore(actor: Actor, versionId: string): Promise<void> {
    const version = await requireVersion(this.ctx.db, actor, versionId, 'edit')
    const pageId = version.page_id
    await this.live.exclusive([pageId], async () => {
      const target = new Uint8Array(version.ydoc)
      await this.live.change(pageId, actor, async (state) => ({
        update: await this.pool.run({ kind: 'restore', state, version: target }),
        result: undefined,
        // Whatever the restore removes is in this version. What people type meanwhile elsewhere stays.
        version: async () => 'before_restore',
      }))
      // Title and icon belong to the version as well; permissions do not.
      await this.ctx.transaction(actor, async (tx) => {
        const page = await tx.db
          .updateTable('pages')
          .set({
            title: version.title,
            icon: version.icon,
            updated_at: new Date(),
            updated_by: actor.userId,
            updated_by_agent: actor.agent,
          })
          .where('id', '=', pageId)
          .returning(['space_id', 'parent_id'])
          .executeTakeFirstOrThrow()
        await tx.emit('page.updated', {
          pageId,
          spaceId: page.space_id,
          parentId: page.parent_id,
          fields: ['title', 'icon'],
        })
        await tx.audit(
          'page.version_restored',
          { kind: 'page', id: pageId },
          {
            versionId,
            versionAt: version.created_at.toISOString(),
            ...(version.name ? { versionName: version.name } : {}),
          },
        )
      })
    })
  }

  /** Automatic versions: after a pause in editing, and at intervals during long editing. */
  async autoVersions(): Promise<void> {
    const { VERSION_IDLE_MINUTES, VERSION_INTERVAL_MINUTES } = this.ctx.config
    const pageIds = await pagesDueForVersion(this.ctx.db, VERSION_IDLE_MINUTES, VERSION_INTERVAL_MINUTES)
    for (const pageId of pageIds) {
      try {
        await this.live.exclusive([pageId], async () => {
          await this.live.flush(pageId)
          // Nothing new: the authors are already part of the latest version.
          if (await this.ctx.transaction(versionActor(), (tx) => clearAuthors(tx, pageId))) return
          await this.saveVersionNow(pageId, 'auto', null, versionActor())
        })
      } catch (error) {
        this.ctx.log.error({ err: error, pageId }, 'Automatic version failed')
      }
    }
  }

  /**
   * Derives search text and links again for documents derived by older code, in batches of `limit`. Returns how many
   * were derived. Documents that cannot be derived (for example, content of a newer schema) are skipped, so that one
   * of them cannot keep the job busy for ever.
   */
  async rederive(limit = 100): Promise<number> {
    let done = 0
    let after = '00000000-0000-0000-0000-000000000000'
    for (;;) {
      const rows = await this.ctx.db
        .selectFrom('page_docs')
        .select(['page_id', 'revision'])
        .where('derive_version', '<', DERIVE_VERSION)
        .where('page_id', '>', after)
        .orderBy('page_id')
        .limit(limit)
        .execute()
      for (const row of rows) {
        const stored = await loadStored(this.ctx.db, row.page_id)
        if (!stored) continue
        const derived = await this.#derive(stored.state, row.page_id)
        if (!derived) continue
        await this.ctx.transaction(systemActor('Search'), async (tx) => {
          // Only if nobody saved meanwhile; the save derived it then.
          const current = await tx.db
            .selectFrom('page_docs')
            .select('revision')
            .where('page_id', '=', row.page_id)
            .forUpdate()
            .executeTakeFirst()
          if (current?.revision === stored.revision) await writeDerived(tx.db, row.page_id, derived)
        })
        done += 1
      }
      if (rows.length < limit) return done
      after = rows.at(-1)!.page_id
    }
  }

  // Connections ---------------------------------------------------------------------------------------------------------

  async flush(pageId?: string): Promise<void> {
    if (pageId !== undefined) return this.live.flush(pageId)
    if (!this.#closing) return this.live.flush()
    // Shutdown: the connections are closed already; try hard to store what is pending.
    await this.live.stop(SHUTDOWN_FLUSH_MS)
    this.connections.terminate()
    await this.pool.close()
  }

  async disconnect(pageIds: readonly string[], reason: 'deleted' | 'access'): Promise<void> {
    if (reason === 'deleted') this.connections.closePages(pageIds, 'deleted')
    else {
      const pages = new Set(pageIds)
      await this.connections.recheck((live) => pages.has(live.pageId))
    }
  }

  /** Called before the HTTP server closes. */
  beginShutdown(): void {
    this.#closing = true
    this.connections.close()
  }
}
