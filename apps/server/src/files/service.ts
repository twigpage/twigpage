import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import type { FileInfo } from '@twigpage/schema/api'
import { fileRef } from '@twigpage/schema/editor'
import { type Selectable, sql } from 'kysely'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { AppError, badRequest, notFound } from '../core/errors.ts'
import { newId } from '../core/ids.ts'
import { chunks } from '../core/lists.ts'
import type { FileService, NewFileCopy, UploadInput } from '../core/services.ts'
import type { Db } from '../db/index.ts'
import type { FilesTable } from '../db/types.ts'
import { pageAccess, requirePage, visible } from '../permissions/index.ts'
import { cleanName } from './names.ts'
import { DIMENSION_BYTES, detectType, imageSize, SNIFF_BYTES } from './sniff.ts'

export type FileRow = Selectable<FilesTable>

/** Objects that are copied at the same time when a page with files is copied. */
const COPIES_AT_ONCE = 8

/** Everything the app stores has a key that starts like this, followed by the id of the file. */
export const STORAGE_PREFIX = 'files/'
export const storageKey = (fileId: string) => `${STORAGE_PREFIX}${fileId}`

/** Finds new pages for files whose page was deleted for good, see `adoptFiles`. */
export const ADOPT_JOB = 'files.adopt'

export const tooLarge = (limitBytes: number) =>
  new AppError('too_large', `The file is larger than ${Math.round(limitBytes / 1024 / 1024)} MB.`)

export function toInfo(row: FileRow): FileInfo {
  return {
    id: row.id,
    // Files of a page deleted for good are never handed out, see `openRow`.
    pageId: row.page_id ?? '',
    name: row.name,
    mime: row.mime,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    createdAt: row.created_at.toISOString(),
    url: `/api/v1/files/${row.id}/${encodeURIComponent(row.name)}`,
    ref: fileRef(row.id),
  }
}

interface Measured {
  size: number
  sha256: string
  head: Buffer
}

/**
 * Passes the chunks on while it counts, hashes and keeps the start for the image size. Fails once the limit is passed,
 * so a file that is too large is never stored completely.
 */
async function* measure(
  chunks: AsyncIterable<Buffer>,
  first: Buffer[],
  limit: number,
  result: Measured,
): AsyncGenerator<Buffer> {
  const hash = createHash('sha256')
  const head: Buffer[] = []
  let kept = 0
  const pass = (chunk: Buffer) => {
    result.size += chunk.length
    if (result.size > limit) throw tooLarge(limit)
    hash.update(chunk)
    if (kept < DIMENSION_BYTES) {
      const part = chunk.subarray(0, DIMENSION_BYTES - kept)
      head.push(part)
      kept += part.length
    }
  }
  for (const chunk of first) {
    pass(chunk)
    yield chunk
  }
  for await (const chunk of chunks) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    pass(buffer)
    yield buffer
  }
  result.sha256 = hash.digest('hex')
  result.head = Buffer.concat(head)
}

/** Reads until `SNIFF_BYTES` are there or the stream ends; the rest stays in the iterator. */
type Chunks = Iterator<Buffer> | AsyncIterator<Buffer>

async function* remaining(iterator: Chunks): AsyncGenerator<Buffer> {
  for (;;) {
    const next = await iterator.next()
    if (next.done) return
    yield next.value
  }
}

async function peek(iterator: Chunks): Promise<{ chunks: Buffer[]; done: boolean }> {
  const chunks: Buffer[] = []
  let length = 0
  while (length < SNIFF_BYTES) {
    const next = await iterator.next()
    if (next.done) return { chunks, done: true }
    const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
    chunks.push(chunk)
    length += chunk.length
  }
  return { chunks, done: false }
}

/** Errors of the upload stream (size limit of the multipart parser, aborted request) as answers for the caller. */
function uploadError(error: unknown, limit: number): unknown {
  if (error instanceof AppError) return error
  const code = (error as { code?: string }).code
  if (code === 'FST_REQ_FILE_TOO_LARGE') return tooLarge(limit)
  const message = (error as { message?: string }).message ?? ''
  if (
    code === 'ECONNRESET' ||
    code === 'FST_MP_PREMATURE_CLOSE' ||
    /aborted|terminated early|Unexpected end/i.test(message)
  )
    return badRequest('The upload was interrupted.')
  return error
}

export function createFileService(ctx: AppContext): FileService & {
  openRow(actor: Actor, fileId: string): Promise<FileRow>
} {
  const limit = () => ctx.config.MAX_UPLOAD_MB * 1024 * 1024

  async function store(actor: Actor, input: UploadInput): Promise<FileInfo> {
    await requirePage(ctx.db, actor, input.pageId, 'edit')
    const name = cleanName(input.name)
    if (input.sourceId && Buffer.isBuffer(input.body)) {
      // Imports run again; a file they stored already is not stored twice, unless it was replaced in the source.
      const existing = await ctx.db
        .selectFrom('files')
        .selectAll()
        .where('page_id', '=', input.pageId)
        .where('source_id', '=', input.sourceId)
        .where('sha256', '=', createHash('sha256').update(input.body).digest('hex'))
        .executeTakeFirst()
      if (existing) return toInfo(existing)
    }
    const iterator: Chunks = Buffer.isBuffer(input.body)
      ? [input.body][Symbol.iterator]()
      : (input.body[Symbol.asyncIterator]() as AsyncIterator<Buffer>)
    const id = newId()
    const key = storageKey(id)
    const measured: Measured = { size: 0, sha256: '', head: Buffer.alloc(0) }
    let stored = false
    let body: Readable | null = null
    try {
      const start = await peek(iterator)
      const head = Buffer.concat(start.chunks).subarray(0, SNIFF_BYTES)
      const mime = detectType(head, name, start.done)
      const rest = remaining(iterator)
      body = Readable.from(measure(rest, start.chunks, limit(), measured), { objectMode: false })
      stored = true
      await ctx.storage.put(key, body, { mime })
      if (body.errored) throw body.errored
      if (!measured.sha256) throw new Error('The storage finished before it had read the whole file')
      // A parser that cuts the file at its own limit says so only here.
      if ((input.body as { truncated?: boolean }).truncated) throw tooLarge(limit())
      const size = mime.startsWith('image/') ? imageSize(measured.head, mime) : null
      const row = await ctx.transaction(actor, async (tx) => {
        // Access may have changed during a long upload.
        await requirePage(tx.db, actor, input.pageId, 'edit', { lock: true })
        return tx.db
          .insertInto('files')
          .values({
            id,
            page_id: input.pageId,
            storage_key: key,
            name,
            mime,
            size_bytes: measured.size,
            sha256: measured.sha256,
            width: size?.width ?? null,
            height: size?.height ?? null,
            source_id: input.sourceId ?? null,
            created_by: actor.userId,
          })
          .returningAll()
          .executeTakeFirstOrThrow()
      })
      return toInfo(row)
    } catch (error) {
      if (!Buffer.isBuffer(input.body) && !input.body.destroyed) input.body.destroy()
      if (stored) await removeObjects([key])
      // The storage client reports a failed source stream in its own words: the cause is in the stream.
      throw uploadError(body?.errored ?? error, limit())
    }
  }

  /**
   * A failed upload or copy must not leave objects behind that no row knows about, because nothing would ever delete
   * them before the weekly comparison. Objects that have a row stay: a transaction can be complete although its
   * connection broke at the end.
   */
  async function removeObjects(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return
    try {
      const { rows } = await sql<{ storage_key: string }>`
        select storage_key from files where storage_key = any(${keys as string[]}::text[])`.execute(ctx.db)
      const known = new Set(rows.map((row) => row.storage_key))
      await ctx.storage.delete(keys.filter((key) => !known.has(key)))
    } catch (error) {
      ctx.log.error({ err: error, keys }, 'Could not remove the objects of a failed upload or copy')
    }
  }

  async function openRow(actor: Actor, fileId: string): Promise<FileRow> {
    const row = await ctx.db.selectFrom('files').selectAll().where('id', '=', fileId).executeTakeFirst()
    // Files in the trash stay readable for those who may see the page, so that a restored page is complete.
    const access = row?.page_id ? await pageAccess(ctx.db, actor, row.page_id, { allowDeleted: true }) : null
    if (!row || !access) throw notFound('File')
    if (row.unused_since) await markUsed(ctx.db, [row.id])
    return row
  }

  async function prepareCopies<T extends { fileId: string }>(
    actor: Actor,
    wanted: readonly T[],
  ): Promise<(T & { copyId: string })[]> {
    const rows = await visibleFiles(
      ctx.db,
      actor,
      wanted.map((one) => one.fileId),
    )
    const originals = new Map(rows.map((row) => [row.id, row]))
    const copies = wanted.flatMap((one) => {
      const original = originals.get(one.fileId.toLowerCase())
      return original ? [{ copy: { ...one, copyId: newId() }, original }] : []
    })
    const started: string[] = []
    const waiting = [...copies]
    const work = async () => {
      for (let next = waiting.shift(); next; next = waiting.shift()) {
        const key = storageKey(next.copy.copyId)
        started.push(key)
        await ctx.storage.put(key, await ctx.storage.get(next.original.storage_key), { mime: next.original.mime })
      }
    }
    const workers = Array.from({ length: COPIES_AT_ONCE }, () =>
      work().catch((error: unknown) => {
        waiting.length = 0
        throw error
      }),
    )
    const failed = (await Promise.allSettled(workers)).find((result) => result.status === 'rejected')
    if (failed) {
      await removeObjects(started)
      throw failed.reason
    }
    return copies.map(({ copy }) => copy)
  }

  return {
    store,
    openRow,
    async open(actor, fileId) {
      const row = await openRow(actor, fileId)
      return { info: toInfo(row), stream: () => ctx.storage.get(row.storage_key) }
    },
    async info(fileIds) {
      const ids = [...new Set(fileIds)].filter(isId)
      if (ids.length === 0) return new Map()
      const rows = await ctx.db.selectFrom('files').selectAll().where(sql<boolean>`id = any(${ids}::uuid[])`).execute()
      return new Map(rows.filter((r) => r.page_id).map((row) => [row.id, toInfo(row)]))
    },
    prepareCopies,
    insertCopies,
    discardCopies: (copyIds) => removeObjects(copyIds.map(storageKey)),
    async release(tx, pageIds) {
      await sql`update files set unused_since = coalesce(unused_since, now())
        where page_id = any(${pageIds as string[]}::uuid[])`.execute(tx.db)
    },
    adopt(tx) {
      // Looking through all documents takes too long for the transaction, which holds the lock of the tree. If the
      // process ends right here, the daily clean-up does it.
      tx.afterCommit(() => {
        ctx.jobs
          .enqueue(ADOPT_JOB, {}, { key: ADOPT_JOB })
          .catch((error: unknown) => ctx.log.error({ err: error }, 'Could not look for new pages of files'))
      })
    },
    async copyTo(actor, fileIds, pageId) {
      await requirePage(ctx.db, actor, pageId, 'edit')
      const rows = await visibleFiles(ctx.db, actor, fileIds)
      const result = new Map(rows.filter((row) => row.page_id === pageId).map((row) => [row.id, row.id]))
      const others = rows.filter((row) => row.page_id !== pageId).map((row) => ({ fileId: row.id, pageId }))
      const copies = await prepareCopies(actor, others)
      try {
        const written = await insertCopies(ctx.db, actor, copies)
        for (const { fileId, copyId } of copies) if (written.has(copyId)) result.set(fileId, copyId)
      } finally {
        await removeObjects(copies.map(({ copyId }) => storageKey(copyId)))
      }
      return result
    },
  }
}

/** The files the actor may see: those of pages the actor may see, in the trash as well. Others are left out. */
async function visibleFiles(db: Db, actor: Actor, fileIds: readonly string[]): Promise<FileRow[]> {
  const ids = [...new Set(fileIds)].filter(isId)
  if (ids.length === 0) return []
  // As one array: the pages of a large copy can name more ids than a statement may have parameters.
  return db
    .selectFrom('files')
    .innerJoin('pages', 'pages.id', 'files.page_id')
    .selectAll('files')
    .where(sql<boolean>`files.id = any(${ids}::uuid[])`)
    .where(visible(actor))
    .execute()
}

async function insertCopies(db: Db, actor: Actor, copies: readonly NewFileCopy[]): Promise<Set<string>> {
  const written = new Set<string>()
  for (const part of chunks(copies)) {
    const copyIds = part.map((copy) => copy.copyId)
    // The right to see the original is checked again here: copying it would reveal its content.
    const { rows } = await sql<{ id: string }>`
      insert into files (id, page_id, storage_key, name, mime, size_bytes, sha256, width, height, created_by)
      select c.id, c.page_id, c.storage_key, f.name, f.mime, f.size_bytes, f.sha256, f.width, f.height,
        ${actor.userId}::uuid
      from unnest(${part.map((copy) => copy.fileId)}::uuid[], ${copyIds}::uuid[], ${copyIds.map(storageKey)}::text[],
        ${part.map((copy) => copy.pageId)}::uuid[]) as c(original, id, storage_key, page_id)
      join files f on f.id = c.original join pages p on p.id = f.page_id
      where ${visible(actor, 'view', 'p.access_root')}
      returning id`.execute(db)
    for (const row of rows) written.add(row.id)
  }
  return written
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isId = (value: string) => ID.test(value)

/** Clears the mark of files that turned out to be in use. */
export async function markUsed(db: Db, fileIds: readonly string[]): Promise<void> {
  if (fileIds.length === 0) return
  await db
    .updateTable('files')
    .set({ unused_since: null })
    .where(sql<boolean>`id = any(${fileIds as string[]}::uuid[])`)
    .where('unused_since', 'is not', null)
    .execute()
}
