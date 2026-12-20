import {
  type Connection,
  type Document,
  type Extension,
  Hocuspocus,
  isTransactionOrigin,
  type TransactionOrigin,
} from '@hocuspocus/server'
import type { VersionKind } from '@twigpage/schema/api'
import { COLLAB_REASONS, DOC_FRAGMENT, encodeLostWords, SAVED_MESSAGE, SCHEMA_VERSION } from '@twigpage/schema/editor'
import { type Actor, systemActor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { AppError } from '../core/errors.ts'
import { newId } from '../core/ids.ts'
import type { Tx } from '../core/transaction.ts'
import { isTaskFailure, type WorkerPool } from './pool.ts'
import { type ApplyOptions, LostWords, Rescue, type Stray } from './rescue.ts'
import {
  type Author,
  loadStored,
  type SaveOutcome,
  type StoredDoc,
  saveActor,
  saveInTx,
  storedRevision,
} from './store.ts'
import type { Derived } from './tasks.ts'
import { insertVersion, type Snapshot } from './versions.ts'
import { Watch } from './watch.ts'
import {
  applyUpdate,
  containsItems,
  encodeState,
  isInvalidContent,
  mergeUpdates,
  Stamper,
  stateVectorOf,
  unknownStamps,
} from './ydoc.ts'

/**
 * Open documents and how they get saved. Hocuspocus keeps one Yjs document per open page in memory; browsers connect
 * through `connections.ts`, server changes (agents, restores) go through `change`.
 *
 * Saving: Hocuspocus calls `onStoreDocument` a moment after changes stop (SAVE_DEBOUNCE_MS, at the latest after
 * SAVE_MAX_DEBOUNCE_MS). A failed save is repeated with growing pauses, and a document with unsaved changes is never
 * unloaded. A save that finds a newer revision in the database (another process wrote the page) merges the stored
 * state into the live document and saves again, so text from both sides survives.
 *
 * A server change is computed from a copy of the document, which takes a moment on a long page. Changes of others in
 * that moment stay, but not inside something the change deletes or moves. Then it is computed again from the document
 * as it is by then (`Watch`), so that its own checks see what is new. If somebody never stops typing there, the change
 * is made anyway.
 *
 * Whatever comes into an open document from outside goes through `#apply`: what people typed into a block that is moved
 * or removed at that moment follows the block (`Rescue`). Words without a place go into a version with the next save,
 * and their author is told. A block that changes made at the same moment left in a shape the schema does not allow is
 * repaired right there (`repair-blocks.ts`), and when a page is loaded; only the server repairs, browsers wait for it.
 * With several processes, the one that first holds both changes repairs: it merges what another one stored and stores
 * the repair with its next save, before anybody else can hold both.
 *
 * A state that cannot be loaded again never replaces one that can. If merging or repairing throws, the document in
 * memory may be half changed: it is dropped without saving and its connections are closed (`#break`). The page opens
 * again from what is stored; browsers send what they have that is not stored, and their people see that it is not
 * saved until then. Updates that nest too deeply, the one known cause, are refused before they are applied
 * (`connections.ts`, `depth.ts`).
 */

/** Context of a connection or server change, as Hocuspocus hands it to the hooks. */
export interface LiveContext {
  actor?: Actor
  /** Changes merged from the database have no author. */
  merge?: boolean
  /** A server change that was stored before it was applied (see `change`). */
  stored?: boolean
  [key: string]: unknown
}

interface PendingAuthor extends Author {
  /** Change counter of the author's last change. */
  seq: number
}

/** Bookkeeping per open document. */
export interface Tracker {
  /** Revision in `page_docs` the document is based on. */
  revision: number
  /** Counts changes; equal to `savedSeq` when nothing is unsaved. */
  dirtySeq: number
  savedSeq: number
  /** Approximate size in bytes: the last saved size plus the updates since. */
  size: number
  authors: Map<string, PendingAuthor>
  failures: number
  retry: NodeJS.Timeout | null
  /** The page has been deleted for good: nothing to save any more. */
  purged: boolean
  /** Loaded with content the schema does not allow; repaired right after loading. */
  repair: boolean
  /** Writes the stamp of each save (see `Stamper`); null until the next save. */
  stamper: Stamper | null
  rescue: Rescue
  /** Words that have no place on the page: those for the next save, and the last ones that are in a version. */
  lost: Loss[]
}

interface Loss {
  id: string
  words: LostWords
  /** The connection of the one who typed them; null if unknown. */
  connection: Connection | null
  /**
   * `open`: waits for the next save. `storing`: on its way into a version. `kept`: in a version. What arrives then and
   * goes on with the same words makes it `open` again, so that nobody gets a word in two pieces.
   */
  state: 'open' | 'storing' | 'kept'
}

/** What documents need to know of the browsers that have them open. */
export interface Browsers {
  /** The connection that shows the presence of a Yjs client, if there is one. A hidden browser tab shows none. */
  connectionOf(document: Document, client: number): Connection | null
  /** Ends the connections to pages. */
  closePages(pageIds: readonly string[], reason: string): void
}

/** What a server change wants to write. */
export interface Computed {
  /** A Yjs update for each page, or null for no change. */
  updates: (Uint8Array | null)[]
  /** Asked when it is sure that the updates still fit: the kind of version that keeps each page as it was before. */
  versions?: (() => Promise<(VersionKind | null)[]>) | undefined
}

/** Thrown from hooks to refuse a connection; the provider receives `reason`. Without `message` Hocuspocus logs nothing. */
export const refusal = (reason: string) => ({ reason })

const MAX_BACKOFF_MS = 5000

/** Ends a joint save transaction without committing anything. Without outcomes, people changed the same blocks. */
class ConflictAbort extends Error {
  readonly outcomes: SaveOutcome[]
  constructor(outcomes: SaveOutcome[] = []) {
    super('conflict')
    this.outcomes = outcomes
  }
}
/** How often something is stored again because another process stored the page first. */
const MERGE_ATTEMPTS = 8
const tooBusy = () =>
  new AppError('conflict', 'Others kept changing the page at the same time. Nothing was changed. Try again.')
/** How often a server change is computed for people who keep typing into what it deletes or moves. */
const TYPING_ATTEMPTS = 3
/** Name of the version that keeps a document before content the schema does not allow was removed. */
export const REPAIR_VERSION_NAME = 'Before removing content that cannot be shown'
/** Name of the version that keeps words which have no place on the page any more, at its end. */
export const LOST_WORDS_VERSION_NAME = 'With words typed into a block that was moved or removed'

/** A change for one document, and what happened there since it was computed. */
interface Change {
  document: Document
  update: Uint8Array
  watch: Watch
  /** Kind of the version that keeps the page as it was before. */
  version: VersionKind | null
  /** The state stored with the change, if others changed the document between computing and storing it. */
  stored?: Uint8Array
}
interface StoredChange extends Change {
  tracker: Tracker
  stamp: Uint8Array
  state: Uint8Array
  /** Change counter of the document that `state` contains. */
  seq: number
  /** Lost words that are stored with the change: from before, and from fitting the change to what people typed. */
  kept: readonly Loss[]
  lost: readonly Loss[]
}
/** `typing`: somebody changed what it deletes or moves. `conflict`: another process stored a page first. */
type Attempt = 'done' | 'typing' | 'conflict'

/** Keeps a page with words that are not on it. It has everything that was stored with `revision`. */
async function keepWords(tx: Tx, pageId: string, state: Uint8Array | null, revision: number): Promise<void> {
  if (state) await insertVersion(tx, pageId, { state, revision }, 'auto', LOST_WORDS_VERSION_NAME)
}
const isOutdated = (changes: readonly Change[]): boolean => changes.some(({ watch, update }) => watch.clashes(update))

/** How many losses a document remembers after they were stored. */
const KEPT_LOSSES = 20
const isUnsaved = ({ state }: Loss): boolean => state !== 'kept'

/** A document with nothing left to write. */
const isSaved = (tracker: Tracker): boolean => tracker.dirtySeq === tracker.savedSeq && !tracker.lost.some(isUnsaved)

/**
 * Page ids are UUIDs, which PostgreSQL compares without regard to case. Live documents and locks are keyed by the
 * lower-case form, so that an id in upper case cannot open a second copy of a page beside the one people edit.
 */
const key = (pageId: string): string => pageId.toLowerCase()

export class LiveDocs {
  readonly hocuspocus: Hocuspocus<LiveContext>
  readonly #ctx: AppContext
  readonly #pool: WorkerPool
  readonly #browsers: Browsers
  readonly #trackers = new WeakMap<Document, Tracker>()
  /** Change counter of the last change each connection sent, for `SAVED_MESSAGE`. */
  readonly #lastChange = new WeakMap<Connection, number>()
  /** The Yjs clients that typed through a connection. */
  readonly #clients = new WeakMap<Connection, Set<number>>()
  readonly #locks = new Map<string, Promise<unknown>>()
  readonly #maxBytes: number
  #stopping = false

  constructor(ctx: AppContext, pool: WorkerPool, browsers: Browsers, extensions: Extension[]) {
    this.#ctx = ctx
    this.#pool = pool
    this.#browsers = browsers
    this.#maxBytes = ctx.config.MAX_DOCUMENT_MB * 1024 * 1024
    this.hocuspocus = new Hocuspocus<LiveContext>({
      name: 'twigpage',
      quiet: true,
      debounce: ctx.config.SAVE_DEBOUNCE_MS,
      maxDebounce: ctx.config.SAVE_MAX_DEBOUNCE_MS,
      unloadImmediately: true,
      extensions: [this.#extension(), ...extensions],
    })
  }

  /**
   * Whether a page has no room for `bytes` more. Only the change that does not fit is refused: one huge paste must not
   * take the page away from everybody else.
   */
  isFull(document: Document | undefined, bytes = 0): boolean {
    const tracker = document && this.#trackers.get(document)
    return tracker !== undefined && tracker.size + bytes > this.#maxBytes
  }

  tracker(document: Document): Tracker | undefined {
    return this.#trackers.get(document)
  }

  /** The open document of a page, if any. */
  open(pageId: string): Document | undefined {
    return this.hocuspocus.documents.get(key(pageId))
  }

  #extension(): Extension {
    return {
      extensionName: 'twigpage-documents',
      onLoadDocument: async ({ documentName, document }) => {
        if (this.#stopping) throw refusal(COLLAB_REASONS.unavailable)
        const { stored, repair } = await this.#load(documentName).catch((error: unknown) => {
          // Refusing is the only safe answer: an empty document would overwrite the stored one at the next save.
          this.#ctx.log.error({ err: error, pageId: documentName }, 'Document cannot be loaded')
          throw refusal(COLLAB_REASONS.unavailable)
        })
        if (!stored) throw refusal(COLLAB_REASONS.noAccess)
        this.#trackers.set(document, {
          revision: stored.revision,
          dirtySeq: 0,
          savedSeq: 0,
          size: stored.state.length,
          authors: new Map(),
          failures: 0,
          retry: null,
          purged: false,
          repair,
          stamper: null,
          rescue: new Rescue(document),
          lost: [],
        })
        return stored.state
      },
      afterLoadDocument: async ({ document }) => {
        const tracker = this.#trackers.get(document)
        if (!tracker) return
        // Blocks that changes made at the same moment left in a shape the schema does not allow, for example by a
        // process that ended before it repaired them. These repairs keep all text, so they need no version.
        try {
          const origin = { source: 'local', context: { merge: true } }
          tracker.rescue.repairAll(document.getXmlFragment(DOC_FRAGMENT), origin)
          if (!tracker.repair) return
          tracker.repair = false
          await this.#repair(document, { state: encodeState(document), revision: tracker.revision })
        } catch (error) {
          // Nothing of the repair may be saved: the document is dropped, the stored state stays as it is.
          this.#forget(tracker)
          this.#ctx.log.error({ err: error, pageId: document.name }, 'Document cannot be repaired')
          throw refusal(COLLAB_REASONS.unavailable)
        }
      },
      onChange: async ({ document, update, transactionOrigin, context }) => {
        const tracker = this.#trackers.get(document)
        if (!tracker) return
        const own = context as LiveContext | undefined
        // A stored server change needs no save of its own, unless other changes wait as well.
        const clean = tracker.savedSeq === tracker.dirtySeq
        tracker.dirtySeq += 1
        if (own?.stored && clean) tracker.savedSeq = tracker.dirtySeq
        tracker.size += update.length
        const origin = isTransactionOrigin(transactionOrigin) ? transactionOrigin : null
        if (origin?.source === 'connection') this.#lastChange.set(origin.connection, tracker.dirtySeq)
        const actor = own?.actor
        if (origin && actor && actor.userId !== null && !(context as LiveContext).merge) {
          const key = `${actor.userId}|${actor.agent}`
          tracker.authors.delete(key)
          tracker.authors.set(key, { userId: actor.userId, agent: actor.agent, seq: tracker.dirtySeq })
        }
      },
      onStoreDocument: async ({ document }) => {
        await this.#saveOrRetry(document)
      },
      beforeUnloadDocument: async ({ document }) => {
        const tracker = this.#trackers.get(document)
        // Unsaved changes stay in memory until a save succeeds.
        if (tracker && !tracker.purged && !isSaved(tracker)) {
          this.#scheduleRetry(document, tracker)
          throw refusal('unsaved')
        }
      },
      afterUnloadDocument: async () => {},
    }
  }

  #load(pageId: string) {
    return this.#ctx.telemetry.step({ kind: 'document.load', details: { pageId } }, async (note) => {
      const stored = await loadStored(this.#ctx.db, pageId)
      if (stored) note({ bytes: stored.state.length })
      return { stored, repair: stored ? await this.#needsRepair(stored) : false }
    })
  }

  /**
   * True if the stored document has content the schema does not allow but was written with this schema version: a
   * broken or hostile client wrote it, and it gets repaired. Content of a newer schema version is refused instead
   * (throws), so that a rollback of the server cannot remove it.
   */
  async #needsRepair(stored: { state: Uint8Array; schemaVersion: number }): Promise<boolean> {
    try {
      await this.#pool.run({ kind: 'validate', state: stored.state })
      return false
    } catch (error) {
      if (!isInvalidContent(error) || stored.schemaVersion > SCHEMA_VERSION) throw error
      return true
    }
  }

  /**
   * Keeps the document in a version, then removes from the live document what the schema does not allow. Without this, one
   * such element would make the page impossible to open, read or edit for everybody.
   */
  async #repair(document: Document, snapshot: Snapshot, isSaving = false): Promise<void> {
    let update: Uint8Array | null
    try {
      update = await this.#pool.run({ kind: 'repair', state: snapshot.state })
    } catch (error) {
      // Loading would run the same repair and fail: this state must not replace the stored one.
      if (!isSaving) throw error
      this.#break(document, this.#trackers.get(document)!, error, 'Repairing the page failed')
      return
    }
    if (!update) return
    await this.#ctx.transaction(systemActor('Editor'), (tx) =>
      insertVersion(tx, document.name, snapshot, 'auto', REPAIR_VERSION_NAME),
    )
    this.#ctx.log.warn(
      { pageId: document.name },
      'Removed content the schema does not allow; the state before is kept in a version',
    )
    this.#apply(document, update, { source: 'local', context: { merge: true } })
  }

  /** Saves now; on failure keeps the document and tries again later. Rethrows so that Hocuspocus keeps it too. */
  async #saveOrRetry(document: Document): Promise<void> {
    const tracker = this.#trackers.get(document)
    if (!tracker) return
    try {
      if (!tracker.purged && !isSaved(tracker))
        await this.#ctx.telemetry.step({ kind: 'document.save', details: { pageId: document.name } }, async (note) => {
          await this.#save(document, tracker)
          note({ bytes: tracker.size })
        })
      tracker.failures = 0
    } catch (error) {
      tracker.failures += 1
      const level = tracker.failures > 3 ? 'error' : 'warn'
      this.#ctx.log[level]({ err: error, pageId: document.name, failures: tracker.failures }, 'Saving failed')
      this.#scheduleRetry(document, tracker)
      throw error
    }
  }

  #scheduleRetry(document: Document, tracker: Tracker): void {
    if (tracker.retry || this.#stopping) return
    const delay = Math.min(MAX_BACKOFF_MS, 250 * 2 ** Math.min(tracker.failures, 10))
    tracker.retry = setTimeout(() => {
      tracker.retry = null
      void this.flushDocument(document)
        .then(() => {
          if (this.hocuspocus.shouldUnloadDocument(document)) return this.hocuspocus.unloadDocument(document)
        })
        .catch(() => {
          // Logged in #saveOrRetry, which also scheduled the next attempt.
        })
    }, delay)
    tracker.retry.unref()
  }

  /** Saves the document now unless it has no unsaved changes. Waits for a save that is running. */
  async flushDocument(document: Document): Promise<void> {
    await document.saveMutex.runExclusive(() => this.#saveOrRetry(document))
  }

  /** Derived data, null if deriving failed, or `invalid` for a document the schema does not allow. */
  async #derive(state: Uint8Array, pageId: string): Promise<Derived | null | 'invalid'> {
    try {
      return await this.#pool.run({ kind: 'derive', state })
    } catch (error) {
      if (isInvalidContent(error)) return 'invalid'
      // Derived data is only for search and backlinks; the derive job tries again later.
      this.#ctx.log.error({ err: error, pageId }, 'Deriving search text failed')
      return null
    }
  }

  async #save(document: Document, tracker: Tracker): Promise<void> {
    let repaired = false
    for (let attempt = 0; attempt < MERGE_ATTEMPTS; attempt++) {
      if (tracker.purged || isSaved(tracker)) return
      const seq = tracker.dirtySeq
      const current = encodeState(document)
      const lost = this.#takeLost(tracker)
      const authors = [...tracker.authors.values()].map(({ userId, agent }) => ({ userId, agent }))
      const derivedOrInvalid = await this.#derive(current, document.name)
      if (derivedOrInvalid === 'invalid' && !repaired) {
        // A client sent content the schema does not allow. Once is enough: a repair that did not help is logged by
        // the derive job, and the state is saved anyway rather than kept unsaved. Loading it repairs the same way.
        repaired = true
        await this.#repair(document, { state: current, revision: tracker.revision }, true)
        if (tracker.purged) return
        continue
      }
      // Deriving failed for another reason. If the state cannot even be read, loading it would fail as well.
      if (derivedOrInvalid === null && !(await this.#isReadable(document, tracker, current))) return
      const derived = derivedOrInvalid === 'invalid' ? null : derivedOrInvalid
      // With what was added to them while the rest was derived: that needs no second version with the same words.
      for (const loss of lost) loss.state = 'storing'
      const withWords = await this.#withWords(current, lost)
      // Made right before the transaction: a stamp that is not stored must not be followed by another one.
      const stamp = this.#stamp(tracker)
      const state = mergeUpdates([current, stamp])
      const outcome: SaveOutcome = await this.#ctx
        .transaction(saveActor(authors), async (tx) => {
          const input = { pageId: document.name, state, revision: tracker.revision, derived, authors }
          const result = await saveInTx(tx, input)
          if (result.kind === 'saved') await keepWords(tx, document.name, withWords, result.revision)
          return result
        })
        .catch((error: unknown) => {
          tracker.stamper = null
          throw error
        })
      if (outcome.kind !== 'saved') tracker.stamper = null
      if (outcome.kind === 'gone') {
        this.#forget(tracker)
        return
      }
      if (outcome.kind === 'conflict') {
        await this.#merge(document, tracker, outcome)
        continue
      }
      this.#keep(tracker, lost)
      tracker.revision = outcome.revision
      tracker.savedSeq = seq
      tracker.size = state.length
      applyUpdate(document, stamp, { source: 'local', context: { stored: true } })
      this.#announceSaved(document, tracker)
      for (const [key, author] of tracker.authors) if (author.seq <= seq) tracker.authors.delete(key)
      return
    }
    throw tooBusy()
  }

  /** Applies what a browser sent. `isStep`: what somebody just did, not what the browser kept while it was away. */
  receive(document: Document, connection: Connection, update: Uint8Array, isStep: boolean): void {
    this.#apply(document, update, { source: 'connection', connection }, { isStep })
  }

  /**
   * Applies an update that was made without knowing everything in the document. Words for which it leaves no place wait
   * for the next version, and the one who typed them hears of it at once.
   */
  #apply(document: Document, update: Uint8Array, origin: TransactionOrigin, options: ApplyOptions = {}): void {
    const tracker = this.#trackers.get(document)!
    const sender = origin.source === 'connection' ? origin.connection : null
    let applied: ReturnType<Rescue['apply']>
    try {
      applied = tracker.rescue.apply(update, origin, {
        // Not `stored`, unlike perhaps the update itself.
        placing: sender ? origin : { source: 'local', context: { merge: true } },
        ...options,
      })
    } catch (error) {
      this.#break(document, tracker, error, 'Merging an update failed')
      throw refusal(COLLAB_REASONS.unavailable)
    }
    const { strays, clients } = applied
    // Several at once are what a browser kept of others.
    if (sender && clients.length === 1)
      this.#clients.set(sender, (this.#clients.get(sender) ?? new Set()).add(clients[0]!))
    if (strays.length === 0) return
    const byWriter = Map.groupBy(strays, ({ isLate, id }) => (isLate ? sender : this.#writer(document, id.client)))
    for (const [connection, theirs] of byWriter) this.#lose(tracker, connection, theirs)
  }

  #writer(document: Document, client: number): Connection | null {
    const typing = document.getConnections().find((connection) => this.#clients.get(connection)?.has(client))
    return typing ?? this.#browsers.connectionOf(document, client)
  }

  #lose(tracker: Tracker, connection: Connection | null, strays: readonly Stray[]): void {
    const known =
      tracker.lost.find(({ words }) => words.isContinuedBy(strays)) ??
      tracker.lost.find((loss) => loss.state === 'open' && loss.connection === connection)
    const loss: Loss = known ?? { id: newId(), words: new LostWords(), connection, state: 'open' }
    const before = loss.words.text
    loss.words.add(strays)
    if (loss.words.text === before) return
    loss.state = 'open'
    // Its author may have a new connection by now, or was unknown.
    loss.connection = connection ?? loss.connection
    if (!known) tracker.lost.push(loss)
    this.#tell(loss)
  }

  #tell({ id, words, connection }: Loss): void {
    connection?.sendStateless(encodeLostWords({ id, text: words.text }))
  }

  /** The lost words for the version that is stored now. */
  #takeLost(tracker: Tracker): Loss[] {
    const lost = tracker.lost.filter(isUnsaved)
    for (const loss of lost) loss.state = 'storing'
    return lost
  }

  /** Lost words are in a version now, except for those to which something was added meanwhile. */
  #keep(tracker: Tracker, lost: readonly Loss[]): void {
    for (const loss of lost) if (loss.state === 'storing') loss.state = 'kept'
    const old = tracker.lost.filter((loss) => !isUnsaved(loss)).slice(0, -KEPT_LOSSES)
    tracker.lost = tracker.lost.filter((loss) => !old.includes(loss))
  }

  /** The page with lost words at its end, or null if there are none. */
  async #withWords(state: Uint8Array, lost: readonly { words: { text: string } }[]): Promise<Uint8Array | null> {
    const lines = lost.flatMap(({ words }) => words.text.split('\n'))
    return lines.length > 0 ? this.#pool.run({ kind: 'withLines', state, lines }) : null
  }

  /**
   * Takes in what another process stored. Like loading, this refuses content of a newer schema: the next repair would
   * remove it. Then nothing here can be saved any more, and the browsers keep what is not saved until they reach a
   * server that knows the schema.
   */
  async #merge(document: Document, tracker: Tracker, stored: StoredDoc): Promise<void> {
    this.#ctx.log.warn({ pageId: document.name, revision: stored.revision }, 'Merging a newer stored document')
    if (stored.schemaVersion > SCHEMA_VERSION)
      await this.#needsRepair(stored).catch((error: unknown) => {
        if (!isInvalidContent(error)) throw error
        this.#forget(tracker)
        this.#browsers.closePages([document.name], COLLAB_REASONS.unavailable)
        this.#ctx.log.error(
          { err: error, pageId: document.name },
          'The page has content of a newer version of Twigpage',
        )
        throw new AppError('internal', 'The page content cannot be loaded.')
      })
    // Needs no save of its own if everything here is stored.
    this.#apply(document, stored.state, { source: 'local', context: { merge: true, stored: true } }, { isStored: true })
    tracker.revision = stored.revision
  }

  /** Makes sure that the document has everything that is stored, also by another process. */
  async #catchUp(document: Document): Promise<void> {
    const tracker = this.#trackers.get(document)!
    if (tracker.purged || (await storedRevision(this.#ctx.db, document.name)) === tracker.revision) return
    // A save of this process may be on its way.
    await document.saveMutex.runExclusive(async () => {
      const stored = await loadStored(this.#ctx.db, document.name)
      if (stored && stored.revision !== tracker.revision) await this.#merge(document, tracker, stored)
    })
  }

  /** Tells every connection whose last change is stored now that all it sent is in the database (`SAVED_MESSAGE`). */
  #announceSaved(document: Document, tracker: Tracker): void {
    for (const connection of document.getConnections())
      if (this.#isStored(tracker, connection)) connection.sendStateless(SAVED_MESSAGE)
  }

  /** Whether everything a connection sent is in the database (true if it sent nothing). */
  allStored(document: Document, connection: Connection): boolean {
    const tracker = this.#trackers.get(document)
    return tracker !== undefined && this.#isStored(tracker, connection)
  }

  #isStored(tracker: Tracker, connection: Connection): boolean {
    const last = this.#lastChange.get(connection) ?? 0
    return last <= tracker.savedSeq && !tracker.lost.some((loss) => isUnsaved(loss) && loss.connection === connection)
  }

  #stamp(tracker: Tracker): Uint8Array {
    tracker.stamper ??= new Stamper()
    return tracker.stamper.next(tracker.revision + 1)
  }

  /**
   * Whether a client's update holds stamps of saves the database does not have: then the database was restored
   * from an older backup after the client last synced, and its state must not be merged (see `Stamper`). Stamps the
   * live document lacks but the database has are fine: another instance saved them.
   */
  async lostHistory(document: Document, update: Uint8Array): Promise<boolean> {
    const unknown = unknownStamps(stateVectorOf(document), update)
    if (unknown.length === 0) return false
    const stored = await loadStored(this.#ctx.db, document.name)
    return stored !== null && !containsItems(stored.state, unknown)
  }

  /** A page deleted for good: drop its document without saving. */
  #forget(tracker: Tracker): void {
    tracker.purged = true
    tracker.savedSeq = tracker.dirtySeq
    if (tracker.retry) clearTimeout(tracker.retry)
    tracker.retry = null
  }

  /**
   * Drops a document that is no longer safe to keep or to store, see the comment of the class. Its connections close
   * as for a page that cannot be loaded, so browsers come back to the stored state and send what it lacks.
   */
  #break(document: Document, tracker: Tracker, error: unknown, what: string): void {
    this.#ctx.log.error({ err: error, pageId: document.name }, `${what}; the page goes back to its stored state`)
    this.#forget(tracker)
    this.hocuspocus.debouncer.cancel(`onStoreDocument-${document.name}`)
    this.#browsers.closePages([document.name], COLLAB_REASONS.unavailable)
  }

  /**
   * Whether a state whose derived data failed can be read as a page (`validate`; content the schema does not allow is
   * readable, loading repairs it). If not, the document is dropped (`#break`); a worker that is away throws instead,
   * and the save is tried again later.
   */
  async #isReadable(document: Document, tracker: Tracker, state: Uint8Array): Promise<boolean> {
    try {
      await this.#pool.run({ kind: 'validate', state })
      return true
    } catch (error) {
      if (isInvalidContent(error)) return true
      if (!isTaskFailure(error)) throw error
      this.#break(document, tracker, error, 'The page cannot be read any more')
      return false
    }
  }

  /** Marks documents of purged pages so that nothing tries to save them, and closes their connections. */
  purge(pageIds: readonly string[]): void {
    for (const pageId of pageIds) {
      const document = this.open(pageId)
      const tracker = document && this.#trackers.get(document)
      if (document && tracker) {
        this.#forget(tracker)
        this.hocuspocus.debouncer.cancel(`onStoreDocument-${pageId}`)
      }
    }
  }

  /**
   * The open document, or the stored one, with the stored revision whose content it has for certain. Null if the page
   * has no document.
   */
  async current(pageId: string): Promise<Snapshot | null> {
    const document = this.open(pageId)
    const tracker = document && this.#trackers.get(document)
    if (tracker && !document.isLoading) return { state: encodeState(document), revision: tracker.revision }
    return loadStored(this.#ctx.db, pageId)
  }

  /** Like `current`, after saving the open document and taking in what another process stored. */
  async newest(pageId: string): Promise<Snapshot | null> {
    await this.flush(pageId)
    const document = this.open(pageId)
    if (document && !document.isLoading) await this.#catchUp(document)
    return this.current(pageId)
  }

  /** Runs `fn` with no other server change to the same pages at the same time. People keep typing meanwhile. */
  async exclusive<T>(pageIds: readonly string[], fn: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(pageIds.map(key))].sort()
    const run = async (index: number): Promise<T> => {
      if (index === sorted.length) return fn()
      const pageId = sorted[index]!
      const previous = this.#locks.get(pageId) ?? Promise.resolve()
      const current = previous.catch(() => {}).then(() => run(index + 1))
      this.#locks.set(pageId, current)
      try {
        return await current
      } finally {
        if (this.#locks.get(pageId) === current) this.#locks.delete(pageId)
      }
    }
    return run(0)
  }

  /**
   * Applies a change computed from the current state to the live document, so that open editors see it at once. The
   * change is stored first and shown afterwards: a success answer means stored, and a failed save leaves the page as
   * it was, so the caller can simply try again. `compute` returns the Yjs update (or null for no change) and perhaps
   * `version`, see `Computed`. It runs again if somebody changed the same blocks meanwhile, so it must do nothing
   * besides computing. Call inside `exclusive`.
   */
  async change<T>(
    pageId: string,
    actor: Actor,
    compute: (
      state: Uint8Array,
    ) => Promise<{ update: Uint8Array | null; result: T; version?: () => Promise<VersionKind | null> }>,
    restate?: (stored: Uint8Array, result: T) => Promise<T>,
  ): Promise<T> {
    let result: T | undefined
    const [stored] = await this.changeTogether([pageId], actor, async ([state]) => {
      const { version, ...computed } = await compute(state!)
      result = computed.result
      return { updates: [computed.update], versions: version && (async () => [await version()]) }
    })
    return stored && restate ? restate(stored, result as T) : (result as T)
  }

  /**
   * Like `change` for several pages: all of them are stored in one transaction, and only then shown to their editors.
   * So blocks moved between pages are never lost or doubled, also if the process dies in between. Returns for each
   * page the state that was stored if it holds more than the change computed from it: what others did in between.
   */
  async changeTogether(
    pageIds: readonly string[],
    actor: Actor,
    compute: (states: Uint8Array[]) => Promise<Computed>,
  ): Promise<(Uint8Array | null)[]> {
    const connections = []
    try {
      for (const pageId of pageIds) connections.push(await this.#connect(key(pageId), actor))
      const documents = connections.map((connection) => connection.document!)
      let typed = 0
      const stored: (Uint8Array | null)[] = documents.map(() => null)
      for (let attempt = 1; attempt <= MERGE_ATTEMPTS; attempt++) {
        const outcome = await this.#tryChange(documents, actor, compute, typed < TYPING_ATTEMPTS - 1, stored)
        if (outcome === 'done') return stored
        if (outcome === 'typing') typed++
      }
      throw tooBusy()
    } finally {
      for (const connection of connections) await connection.disconnect()
    }
  }

  /**
   * Computes a change, stores and applies it. Unless it is done, it has to be computed again. Only with `mayRepeat`
   * because of people who type.
   */
  async #tryChange(
    documents: readonly Document[],
    actor: Actor,
    compute: (states: Uint8Array[]) => Promise<Computed>,
    mayRepeat: boolean,
    stored: (Uint8Array | null)[],
  ): Promise<Attempt> {
    for (const document of documents) await this.#catchUp(document)
    const watches = documents.map((document) => new Watch(document))
    try {
      const { updates, versions } = await compute(documents.map((document) => encodeState(document)))
      const changes: Change[] = documents.flatMap((document, index) => {
        const update = updates[index]
        return update ? [{ document, update, watch: watches[index]!, version: null }] : []
      })
      for (const { document, update } of changes)
        if (this.isFull(document, update.length))
          throw new AppError('too_large', 'With this change the page would be larger than the size limit.')
      if (mayRepeat && isOutdated(changes)) return 'typing'
      if (changes.length === 0) return 'done'
      const kinds = (await versions?.()) ?? []
      for (const change of changes) {
        change.version = kinds[documents.indexOf(change.document)] ?? null
        // So that the version names everybody who typed until now.
        if (change.version) await this.flushDocument(change.document)
      }
      const outcome = await this.#ctx.telemetry.step(
        {
          kind: 'document.save',
          ...(changes.length === 1 ? { details: { pageId: changes[0]!.document.name } } : {}),
        },
        () => this.#storeThenApply(changes, actor, mayRepeat),
      )
      for (const change of changes) stored[documents.indexOf(change.document)] = change.stored ?? null
      return outcome
    } finally {
      for (const watch of watches) watch.stop()
    }
  }

  async #storeThenApply(changes: readonly Change[], actor: Actor, mayRepeat: boolean): Promise<Attempt> {
    const sorted = [...changes].sort((a, b) => a.document.name.localeCompare(b.document.name))
    const locked = async (index: number): Promise<Attempt> =>
      index < sorted.length
        ? sorted[index]!.document.saveMutex.runExclusive(() => locked(index + 1))
        : this.#store(sorted, actor, mayRepeat)
    return locked(0)
  }

  /**
   * Stores each document with its update in one transaction, then applies the updates to the live documents. The last
   * look at what people typed is at the end of the transaction. What arrives during its commit is rescued when the
   * change is shown.
   */
  async #store(changes: readonly Change[], actor: Actor, mayRepeat: boolean): Promise<Attempt> {
    if (mayRepeat && isOutdated(changes)) return 'typing'
    const before = await Promise.all(changes.map((change) => this.#prepare(change)))
    const author = actor.userId !== null ? [{ userId: actor.userId, agent: actor.agent }] : []
    const items = await Promise.all(
      before.map(async ({ authors, ...item }) => {
        const state = mergeUpdates([item.current, item.update])
        return {
          ...item,
          state,
          // A document that needs a repair is saved as it is here; its own next save or load repairs it.
          derived: await this.#derive(state, item.document.name).then((result) =>
            result === 'invalid' ? null : result,
          ),
          withWords: await this.#withWords(state, [...item.kept, ...item.lost]),
          authors: authors
            .filter((entry) => !author.some((a) => a.userId === entry.userId && a.agent === entry.agent))
            .concat(author),
        }
      }),
    )
    // Made right before the transaction: see `#save`.
    const stamped = items.map((item) => {
      const stamp = this.#stamp(item.tracker)
      return { ...item, stamp, state: mergeUpdates([item.state, stamp]) }
    })
    const outcomes = await this.#ctx
      .transaction(saveActor(items.flatMap((item) => item.authors)), async (tx) => {
        const results: SaveOutcome[] = []
        for (const { document, tracker, version, current, withWords, state, derived, authors } of stamped) {
          const pageId = document.name
          const { revision } = tracker
          if (version) await insertVersion(tx, pageId, { state: current, revision }, version, null)
          const outcome = await saveInTx(tx, { pageId, state, revision, derived, authors })
          results.push(outcome)
          // A conflict rolls everything back; the change is computed again from the merged state.
          if (outcome.kind !== 'saved') throw new ConflictAbort(results)
          await keepWords(tx, pageId, withWords, outcome.revision)
        }
        if (mayRepeat && isOutdated(stamped)) throw new ConflictAbort()
        return results
      })
      .catch((error: unknown) => {
        for (const item of items) item.tracker.stamper = null
        if (error instanceof ConflictAbort) return error.outcomes
        throw error
      })
    for (const [index, outcome] of outcomes.entries()) {
      const { document, tracker } = items[index]!
      if (outcome.kind === 'gone') {
        this.#forget(tracker)
        throw new AppError('not_found', 'Page not found.')
      }
      if (outcome.kind === 'conflict') await this.#merge(document, tracker, outcome)
    }
    // Either all of them are stored or, after a conflict with any of them, none.
    const revisions = outcomes.flatMap((outcome) => (outcome.kind === 'saved' ? [outcome.revision] : []))
    if (revisions.length < items.length) return outcomes.length === 0 ? 'typing' : 'conflict'
    for (const [index, revision] of revisions.entries()) {
      this.#show(stamped[index]!, revision, actor)
      if (items[index]!.others) changes[index]!.stored = items[index]!.state
    }
    // Keeps what was typed in the last moment. If that fails, it is logged, and the next save does it.
    for (const { document, tracker } of items)
      if (tracker.lost.some(isUnsaved)) await this.#saveOrRetry(document).catch(() => {})
    return 'done'
  }

  /**
   * Notes the document as it is now, as the state that the change goes into. If it is too late to compute the change
   * again, it is fitted to what people typed since then.
   */
  async #prepare(change: Change) {
    const { document, update, watch } = change
    const tracker = this.#trackers.get(document)!
    const current = encodeState(document)
    const noted = {
      ...change,
      tracker,
      current,
      seq: tracker.dirtySeq,
      authors: [...tracker.authors.values()].map(({ userId, agent }) => ({ userId, agent })),
      kept: this.#takeLost(tracker),
      // Then the stored state is not what the change was computed for, and its caller may want to see it.
      others: watch.seen,
    }
    if (!watch.clashes(update)) return { ...noted, lost: [] }
    watch.restart()
    const fitted = await this.#pool.run({ kind: 'fit', state: current, update })
    const lost = fitted.lost.map(({ client, words }): Loss => {
      return { id: newId(), words: new LostWords(words), connection: this.#writer(document, client), state: 'storing' }
    })
    return { ...noted, update: fitted.update, lost }
  }

  /** Shows a stored change to everybody who has the page open. */
  #show(
    { document, update, stamp, tracker, seq, state, kept, lost }: StoredChange,
    revision: number,
    actor: Actor,
  ): void {
    tracker.revision = revision
    tracker.savedSeq = seq
    tracker.size = state.length
    tracker.lost.push(...lost)
    this.#keep(tracker, [...kept, ...lost])
    for (const [key, entry] of tracker.authors) if (entry.seq <= seq) tracker.authors.delete(key)
    this.#apply(document, update, { source: 'local', context: { actor, stored: true } })
    applyUpdate(document, stamp, { source: 'local', context: { stored: true } })
    for (const loss of lost) this.#tell(loss)
    this.#announceSaved(document, tracker)
  }

  async #connect(pageId: string, actor: Actor) {
    if (this.#stopping) throw new AppError('conflict', 'The server is shutting down.')
    try {
      return await this.hocuspocus.openDirectConnection(pageId, { actor })
    } catch (error) {
      const reason = (error as { reason?: string }).reason
      if (reason === COLLAB_REASONS.noAccess) throw new AppError('not_found', 'Page not found.')
      throw new AppError('internal', 'The page content cannot be loaded.')
    }
  }

  /** Saves pending changes. Without a page: all open documents, retrying until `deadline` (for shutdown). */
  async flush(pageId?: string, deadline?: number): Promise<void> {
    if (pageId !== undefined) {
      const document = this.open(pageId)
      if (document && !document.isLoading) await this.flushDocument(document)
      return
    }
    const pending = [...this.hocuspocus.documents.values()]
    let failed: unknown = null
    await Promise.all(
      pending.map(async (document) => {
        for (;;) {
          try {
            await this.flushDocument(document)
            return
          } catch (error) {
            if (deadline === undefined || Date.now() > deadline) {
              failed = error
              return
            }
            await new Promise((resolve) => setTimeout(resolve, 500))
          }
        }
      }),
    )
    if (failed) throw failed
  }

  /** Stops taking changes and saves everything that is pending, trying for up to `ms`. */
  async stop(ms: number): Promise<void> {
    this.#stopping = true
    this.hocuspocus.closeConnections()
    try {
      await this.flush(undefined, Date.now() + ms)
    } catch (error) {
      this.#ctx.log.fatal({ err: error }, 'Unsaved changes could not be stored before the shutdown')
    } finally {
      for (const document of this.hocuspocus.documents.values()) {
        const tracker = this.#trackers.get(document)
        if (tracker?.retry) clearTimeout(tracker.retry)
      }
    }
  }
}
