import { randomUUID } from 'node:crypto'
import type { TwigpageBlock } from '@twigpage/schema/editor'
import { sql } from 'kysely'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { AppError } from '../core/errors.ts'
import { newIds } from '../core/ids.ts'
import type { DocContent, PreparedDoc } from '../core/services.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db, PageRow } from '../db/index.ts'

/*
 * Copies of pages (duplicating, pages from a template) must stand on their own: somebody who may see only the copy
 * must not get broken images, and links inside the copied set must lead to the copies, not back to the originals.
 *
 * Reading the documents, copying the files and building the new documents takes seconds for a large tree. All of that
 * happens before the transaction, which holds the lock of the tree: there `check` only makes sure that the originals
 * are still the same, and everything is written in batches.
 */

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/** Replaces every id that one of the maps knows, wherever it appears: props, hrefs, `tp-file:` urls, file arrays. */
function replaceIds(text: string, maps: readonly ReadonlyMap<string, string>[]): string {
  return text.replace(UUID, (id) => {
    const key = id.toLowerCase()
    for (const map of maps) {
      const to = map.get(key)
      if (to) return to
    }
    return id
  })
}

const idsIn = (text: string): string[] => [...new Set(text.match(UUID)?.map((id) => id.toLowerCase()) ?? [])]

/** Gives every block a new id, the same one as before when `ids` knows the block, and adds the new ids to `ids`. */
function withNewIds(blocks: readonly TwigpageBlock[], ids: Map<string, string>): TwigpageBlock[] {
  return blocks.map((block) => {
    const key = block.id.toLowerCase()
    const id = ids.get(key) ?? randomUUID()
    ids.set(key, id)
    return { ...block, id, children: withNewIds(block.children, ids) } as TwigpageBlock
  })
}

/** The copy of a file for the copy of `originalPageId`. */
interface FileCopy {
  fileId: string
  copyId: string
  originalPageId: string
}

/** A page to copy. `editable`: the actor may change the copy, which then gets its own files. */
export type Original = PageRow & { editable: boolean }

/** An original page with everything that was read and computed for its copy. */
interface Prepared {
  /** What all of this depends on. Anything else of the page is read again when the copy is written. */
  stamp: string
  /** Number of saves of the document, apart from the stamp: people may type all the time. */
  revision: number | null
  /** The blocks with their new ids as JSON, still with the references of the original. */
  text: string
  blockIds: Map<string, string>
  /** Original file → its copy for this page. */
  files: Map<string, string>
  copies: readonly FileCopy[]
  doc: PreparedDoc | null
  /** The new blocks, if they mention people. */
  mentions: readonly TwigpageBlock[] | null
}

const stampOf = (page: Original): string =>
  JSON.stringify([page.editable, page.icon, page.cover, page.properties, page.database_id])

/** How often the originals are read again because they changed before the transaction had the lock. */
const ATTEMPTS = 5
/** After as many attempts a document may be a few seconds old: somebody is typing on one of the pages. */
const DOCUMENT_ATTEMPTS = 3
/** Documents read at the same time. The other workers stay free for people who type. */
const READ_TOGETHER = 2
/** Documents that a worker builds in one run: their number and their length. */
const BUILT_TOGETHER = 250
const BUILT_LENGTH = 1_000_000

class OriginalsChanged extends AppError {
  constructor() {
    super('conflict', 'These pages are being changed right now. Please try again in a moment.')
  }
}

/**
 * Reads the originals, prepares their copies and runs `write` in a transaction. If the originals changed before the
 * transaction got the lock, only what changed is prepared again.
 */
export async function copying<T>(
  ctx: AppContext,
  actor: Actor,
  read: () => Promise<readonly Original[]>,
  write: (tx: Tx, copies: PageCopies) => Promise<T>,
  idsFor: (count: number) => string[] = newIds,
): Promise<T> {
  const copies = new PageCopies(ctx, actor, idsFor)
  try {
    for (let attempt = 1; ; attempt++) {
      await copies.prepare(await read(), attempt)
      try {
        return await ctx.transaction(actor, (tx) => write(tx, copies))
      } catch (error) {
        if (!(error instanceof OriginalsChanged) || attempt >= ATTEMPTS) throw error
      }
    }
  } finally {
    await copies.discard()
  }
}

export class PageCopies {
  readonly #ctx: AppContext
  readonly #actor: Actor
  readonly #idsFor: (count: number) => string[]
  readonly #prepared = new Map<string, Prepared>()
  /** Every stored copy of a file, also those that are not needed any more. */
  readonly #stored: string[] = []
  #attempt = 0
  #pages: ReadonlyMap<string, string> = new Map()
  #blocks: ReadonlyMap<string, string> = new Map()

  constructor(ctx: AppContext, actor: Actor, idsFor: (count: number) => string[]) {
    this.#ctx = ctx
    this.#actor = actor
    this.#idsFor = idsFor
  }

  /** Original page id → id of its copy, for every page of this copy. */
  get pages(): ReadonlyMap<string, string> {
    return this.#pages
  }

  /** Outside of the transaction: reads what is new or changed since the last attempt and builds the documents. */
  async prepare(originals: readonly Original[], attempt: number): Promise<void> {
    this.#attempt = attempt
    const ids = originals.map((page) => page.id)
    const samePages = sameList(ids, [...this.#pages.keys()])
    if (!samePages) {
      const copies = this.#idsFor(ids.length)
      this.#pages = new Map(ids.map((id, i) => [id, copies[i]!]))
    }
    const revisions = await revisionsOf(this.#ctx.db, ids)
    const changed = originals.filter((page) => {
      const known = this.#prepared.get(page.id)
      return !known || known.stamp !== stampOf(page) || known.revision !== (revisions.get(page.id) ?? null)
    })
    const waiting = [...changed]
    const work = async () => {
      for (let page = waiting.shift(); page; page = waiting.shift())
        this.#prepared.set(page.id, await this.#read(page, revisions.get(page.id) ?? null))
    }
    await Promise.all(Array.from({ length: READ_TOGETHER }, work))
    await this.#copyFiles(changed)
    // A page may mention blocks of a page that comes after it, so the documents are built when all are read.
    this.#blocks = new Map(ids.flatMap((id) => [...this.#prepared.get(id)!.blockIds]))
    await this.#build(samePages ? changed : originals)
  }

  async #read(page: Original, revision: number | null): Promise<Prepared> {
    const blocks = await this.#ctx.docs.blocks(page.id).catch((error: unknown) => {
      // Deleted for good since the list was made. `check` will notice.
      if (error instanceof AppError && error.code === 'not_found') return []
      throw error
    })
    const blockIds = new Map(this.#prepared.get(page.id)?.blockIds)
    const text = JSON.stringify(withNewIds(blocks, blockIds))
    return { stamp: stampOf(page), revision, text, blockIds, files: new Map(), copies: [], doc: null, mentions: null }
  }

  /**
   * Copies the files that the documents, icons, covers and properties use. Only for copies that the actor may change:
   * a copy with its own grants may be one the actor can only see, and its readers, who are those of the original, can
   * open the original's files.
   */
  async #copyFiles(changed: readonly Original[]): Promise<void> {
    const wanted = changed.flatMap((page) => {
      if (!page.editable) return []
      const prepared = this.#prepared.get(page.id)!
      const own = new Set(prepared.blockIds.values())
      const used = idsIn([page.icon, page.cover, JSON.stringify(page.properties), prepared.text].join(' '))
      return used
        .filter((id) => !own.has(id) && !this.#pages.has(id))
        .map((fileId) => ({ fileId, originalPageId: page.id }))
    })
    const copies = await this.#ctx.files.prepareCopies(this.#actor, wanted)
    this.#stored.push(...copies.map((copy) => copy.copyId))
    const byPage = Map.groupBy(copies, (copy) => copy.originalPageId)
    for (const [pageId, files] of byPage) {
      const prepared = this.#prepared.get(pageId)!
      prepared.copies = files
      prepared.files = new Map(files.map((copy) => [copy.fileId, copy.copyId]))
    }
  }

  async #build(originals: readonly Original[]): Promise<void> {
    let group: { prepared: Prepared; content: DocContent }[] = []
    let length = 0
    const flush = async () => {
      const docs = await this.#ctx.docs.prepare(group.map(({ content }) => content))
      group.forEach(({ prepared }, i) => {
        prepared.doc = docs[i]!
      })
      group = []
      length = 0
    }
    for (const { id } of originals) {
      const prepared = this.#prepared.get(id)!
      const text = replaceIds(prepared.text, this.#maps(id))
      if (group.length >= BUILT_TOGETHER || (group.length > 0 && length + text.length > BUILT_LENGTH)) await flush()
      const blocks = JSON.parse(text) as TwigpageBlock[]
      prepared.mentions = text.includes('"userMention"') ? blocks : null
      group.push({ prepared, content: { blocks } })
      length += text.length
    }
    if (group.length > 0) await flush()
  }

  #maps(pageId: string): ReadonlyMap<string, string>[] {
    return [this.#pages, this.#blocks, this.#prepared.get(pageId)!.files]
  }

  /**
   * Inside the transaction, with the lock of the tree: refuses if `originals`, read there, are not what was prepared.
   * Titles and positions may differ, they are taken from there.
   */
  async check(tx: Tx, originals: readonly Original[]): Promise<void> {
    const ids = originals.map((page) => page.id)
    if (!sameList(ids, [...this.#pages.keys()])) throw new OriginalsChanged()
    if (originals.some((page) => this.#prepared.get(page.id)!.stamp !== stampOf(page))) throw new OriginalsChanged()
    if (this.#attempt >= DOCUMENT_ATTEMPTS) return
    const revisions = await revisionsOf(tx.db, ids)
    if (ids.some((id) => this.#prepared.get(id)!.revision !== (revisions.get(id) ?? null))) throw new OriginalsChanged()
  }

  /** A value of the original page `pageId` with references to the copies: icon, cover or properties. */
  adapted<T>(pageId: string, value: T): T {
    if (value === null || value === undefined) return value
    return JSON.parse(replaceIds(JSON.stringify(value), this.#maps(pageId))) as T
  }

  /** Stores the files and documents of the copies, whose rows must exist. */
  async write(tx: Tx): Promise<void> {
    const pages = [...this.#pages].map(([original, id]) => ({ original, id, prepared: this.#prepared.get(original)! }))
    const files = pages.flatMap(({ id, prepared }) => prepared.copies.map((copy) => ({ ...copy, pageId: id })))
    const written = await this.#ctx.files.insertCopies(tx.db, tx.actor, files)
    const lost = files.filter((file) => !written.has(file.copyId))
    if (lost.length > 0) {
      // A file is gone, or the actor may not see it any more. The next attempt reads the page again, without it.
      for (const { originalPageId } of lost) this.#prepared.delete(originalPageId)
      throw new OriginalsChanged()
    }
    await this.#ctx.docs.createPrepared(
      tx,
      pages.map(({ id, prepared }) => ({ pageId: id, doc: prepared.doc! })),
    )
    await this.#ctx.notifications.rememberMentionsOf(
      tx,
      pages.flatMap(({ id, prepared }) => (prepared.mentions ? [{ pageId: id, blocks: prepared.mentions }] : [])),
    )
  }

  /** Relation links of copied rows and the default templates of copied databases. Call when every copy exists. */
  async links(tx: Tx): Promise<void> {
    await this.#ctx.databases.linkCopies(tx, this.#pages)
  }

  /** Removes the stored files that no row knows about, because the copy failed or they were not needed. */
  async discard(): Promise<void> {
    await this.#ctx.files.discardCopies(this.#stored)
  }
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i])

/** How often each document was saved. The content itself is only read through `ctx.docs`. */
async function revisionsOf(db: Db, pageIds: readonly string[]): Promise<Map<string, number>> {
  const { rows } = await sql<{ page_id: string; revision: number }>`
    select page_id, revision from page_docs where page_id = any(${pageIds as string[]}::uuid[])`.execute(db)
  return new Map(rows.map((row) => [row.page_id, row.revision]))
}
