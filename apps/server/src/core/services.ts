import type { Readable } from 'node:stream'
import type {
  Author,
  BlockOperation,
  ChangeProperties,
  ContentFormat,
  EditResult,
  FileInfo,
  NotificationKind,
  PageContent,
  Row,
  VersionKind,
  View,
} from '@twigpage/schema/api'
import type { TwigpageBlock, TwigpagePartialBlock } from '@twigpage/schema/editor'
import type { Db, PropertyRow } from '../db/index.ts'
import type { Actor } from './actor.ts'
import type { Tx } from './transaction.ts'

/**
 * Interfaces between modules. A module may use another one only through these (or through domain events), so that each
 * can be changed on its own. Functions with an actor check permissions themselves unless noted otherwise.
 */

export interface DocContent {
  blocks?: readonly TwigpagePartialBlock[]
  markdown?: string
}
/** A document that is ready to be stored, with the text and the links derived from it (null: to be derived later). */
export interface PreparedDoc {
  readonly state: Uint8Array
  readonly derived: {
    text: string
    links: { toPage: string; fromBlock: string; toBlock: string | null; kind: 'link' | 'mention' | 'embed' }[]
  } | null
}

export interface DocService {
  /** Creates the document of a new page inside the caller's transaction. Checks no permissions. */
  create(tx: Tx, pageId: string, content: DocContent): Promise<void>
  /**
   * Builds many small documents before the transaction that stores them with `createPrepared`: building takes its time,
   * and a transaction that creates pages holds the lock of the tree.
   */
  prepare(contents: readonly DocContent[]): Promise<PreparedDoc[]>
  /** Like `create` for many new pages, with documents from `prepare`. */
  createPrepared(tx: Tx, docs: readonly { pageId: string; doc: PreparedDoc }[]): Promise<void>
  /** Current blocks, including changes of open editors that are not saved yet. Checks no permissions. */
  blocks(pageId: string): Promise<TwigpageBlock[]>
  /** `section`: the id of a heading, to read only what belongs to it. */
  read(actor: Actor, pageId: string, format: ContentFormat, section?: string): Promise<PageContent>
  /** Applies all operations together to the live document. Refuses outdated blocks with `stale_block`. */
  edit(actor: Actor, pageId: string, operations: readonly BlockOperation[]): Promise<EditResult>
  /**
   * One sentence for everything in Markdown `texts` that a page cannot hold, such as an unknown attribute, and the page
   * links in them and in `inline` texts that lead to no page the actor can open.
   */
  markdownNotes(
    actor: Actor,
    texts: readonly string[],
    inline?: readonly string[],
  ): Promise<{ notes: string[]; deadLinks: string[] }>
  /** Replaces the whole content as a new change, after saving a version of the old state. For imports. */
  replaceAll(
    actor: Actor,
    pageId: string,
    blocks: readonly TwigpagePartialBlock[],
    versionBefore: VersionKind | null,
  ): Promise<void>
  moveBlocks(actor: Actor, fromPageId: string, blockIds: readonly string[], toPageId: string): Promise<void>
  /** Marks a passage (or nothing, if it cannot be found) as commented. Returns the text that was marked. */
  markComment(
    pageId: string,
    threadId: string,
    blockId: string,
    passage: { text: string; occurrence: number },
  ): Promise<string | null>
  unmarkComment(pageId: string, threadId: string): Promise<void>
  /** Saves the current state as a version. */
  saveVersion(tx: Tx, pageId: string, kind: VersionKind, name: string | null): Promise<string>
  /** Writes pending changes of open documents to the database now. Without an id: all documents. */
  flush(pageId?: string): Promise<void>
  /** Ends all connections to a page, for example after it was deleted. */
  disconnect(pageIds: readonly string[], reason: 'deleted' | 'access'): Promise<void>
}

export interface UploadInput {
  pageId: string
  name: string
  mime: string
  body: Readable | Buffer
  /** Id in the system an import reads from. The same content (as a buffer) with the same id is stored once per page. */
  sourceId?: string
}
export interface FileService {
  /** Needs the role `edit` on the page. Determines the type from the content and refuses files above the limit. */
  store(actor: Actor, input: UploadInput): Promise<FileInfo>
  /** Checks that the actor may see the page the file belongs to. */
  open(actor: Actor, fileId: string): Promise<{ info: FileInfo; stream: () => Promise<Readable> }>
  info(fileIds: readonly string[]): Promise<Map<string, FileInfo>>
  /** Copies files to another page, which the actor must be allowed to edit, and returns old id → new id. */
  copyTo(actor: Actor, fileIds: readonly string[], pageId: string): Promise<Map<string, string>>
  /**
   * Copies the stored objects for a later `insertCopies`, one for each entry: the storage is slow, and a transaction that
   * others wait for must not wait for it. Leaves out files the actor may not see. Call `discardCopies` in the end in
   * any case.
   */
  prepareCopies<T extends { fileId: string }>(actor: Actor, wanted: readonly T[]): Promise<(T & { copyId: string })[]>
  /**
   * Creates the files for prepared copies and returns their ids. Leaves out those whose original is gone or may not be
   * seen by the actor any more. Does not check the target pages.
   */
  insertCopies(db: Db, actor: Actor, copies: readonly NewFileCopy[]): Promise<Set<string>>
  /** Removes the stored objects of prepared copies that became no file. */
  discardCopies(copyIds: readonly string[]): Promise<void>
  /** Call before pages are deleted for good. Their files wait for the clean-up. */
  release(tx: Tx, pageIds: readonly string[]): Promise<void>
  /** Gives released files to other pages that use them, soon after the transaction. */
  adopt(tx: Tx): void
}
export interface NewFileCopy {
  fileId: string
  copyId: string
  /** The page the copy belongs to. */
  pageId: string
}

export interface JobOptions {
  /** Jobs of this name that run at the same time. */
  concurrency?: number
  retryLimit?: number
  retryDelaySeconds?: number
  /** Doubles the delay with each attempt. */
  retryBackoff?: boolean
  timeoutSeconds?: number
  /** Cron expression in UTC for a regular run without data. */
  schedule?: string
}
export interface EnqueueOptions {
  /** Enqueue in this transaction: the job exists only if the transaction commits. */
  tx?: Tx
  delaySeconds?: number
  /** While a job with this key waits, further ones are dropped. */
  key?: string
}
export interface JobService {
  define<T extends object>(
    name: string,
    handler: (data: T, signal: AbortSignal) => Promise<void>,
    options?: JobOptions,
  ): void
  enqueue(name: string, data: object, options?: EnqueueOptions): Promise<void>
  /** The data of all jobs of this name that wait or run, to find work whose job got lost. */
  unfinished<T extends object>(name: string): Promise<T[]>
  start(): Promise<void>
  stop(): Promise<void>
  /** Runs everything that is due now, including jobs these create. For tests, instead of `start`. */
  drain(): Promise<void>
}

export interface NotifyInput {
  kind: NotificationKind
  userIds: readonly string[]
  pageId: string | null
  threadId?: string | null
  blockId?: string | null
  excerpt?: string
  /** The same key is delivered only once per person. */
  dedupeKey?: string
}
export interface NotificationService {
  /** Leaves out the actor, disabled accounts and people who may not see the page. */
  notify(tx: Tx, input: NotifyInput): Promise<void>
  /**
   * For copies, pages from templates and imports: the mentions in their content announce nothing. Call in the
   * transaction that creates the page: later, mentions that people added in the meantime could not be told from them.
   */
  rememberMentions(tx: Tx, pageId: string, blocks: readonly unknown[]): Promise<void>
  /** The same for many pages at once. */
  rememberMentionsOf(tx: Tx, pages: readonly { pageId: string; blocks: readonly unknown[] }[]): Promise<void>
  /**
   * For a page that somebody creates with content: tells everybody mentioned there, once per person. `null` stands for
   * content that takes long to read; it is read after the commit.
   */
  announceMentions(tx: Tx, pageId: string, blocks: readonly unknown[] | null): Promise<void>
}

export interface MailService {
  readonly enabled: boolean
  send(message: { to: string; subject: string; text: string; html?: string }): Promise<void>
}

export interface DatabaseService {
  properties(databaseId: string): Promise<PropertyRow[]>
  /** Checks values against the property types, writes them, the relations and the log. Needs the role `edit`. */
  changeProperties(tx: Tx, pageId: string, change: ChangeProperties): Promise<void>
  /**
   * The same for many rows of one database at once. Everything a row or a linked page gets from all changes together is
   * one entry in the log and one event.
   */
  changeRows(tx: Tx, databaseId: string, rows: readonly { pageId: string; change: ChangeProperties }[]): Promise<void>
  /** Creates the database of a new page of kind `database` with a title column and a table view. Checks no permissions. */
  create(tx: Tx, pageId: string): Promise<void>
  /** Takes numbers for new rows, in ascending order, and says which values they start with. Checks no permissions. */
  newRows(tx: Tx, databaseId: string, count: number): Promise<{ numbers: number[]; defaults: Record<string, string> }>
  /** Gives a new row its number and the default values. Checks no permissions. */
  initRow(tx: Tx, databaseId: string, pageId: string): Promise<void>
  /** Copies properties (they keep their ids) and views, for duplicating a database. Templates are copied as pages. */
  copySchema(tx: Tx, fromDatabaseId: string, toDatabaseId: string): Promise<void>
  /**
   * Rows of a saved view with its filter and sorting, flat and in its order, as the actor sees them: for publishing,
   * which reads everything in one transaction `db`. At most `max` rows; `truncated` says that there were more.
   */
  viewRows(
    db: Db,
    actor: Actor,
    databaseId: string,
    viewId: string,
    max: number,
  ): Promise<{ view: View; rows: Row[]; truncated: boolean }>
}

/** Looks up people for display. */
export interface UserDirectory {
  authors(refs: readonly { userId: string | null; agent: boolean }[]): Promise<Author[]>
}
