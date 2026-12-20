import multipart from '@fastify/multipart'
import { FileInfo, Id } from '@twigpage/schema/api'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { AppContext } from '../core/context.ts'
import { AppError, badRequest } from '../core/errors.ts'
import type { Api } from '../core/routes.ts'
import { contentDisposition } from './names.ts'
import type { createFileService, FileRow } from './service.ts'
import { INLINE_TYPES } from './sniff.ts'

type Files = ReturnType<typeof createFileService>

/**
 * Applies to every answer with file content. `sandbox` makes a document without scripts and without its own origin,
 * should a browser ever render a file as a page. It is left out only for PDF, which browsers refuse to show in a
 * sandbox; PDF is shown by the browser's own viewer and nosniff keeps it from being read as anything else.
 */
const CSP_SANDBOX =
  "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox"
const CSP_PDF = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'"

interface Range {
  start: number
  end: number
}

/** One range of `bytes=`; several ranges are answered with the whole file, which the standard allows. */
export function parseRange(header: string | undefined, size: number): Range | 'invalid' | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const [, from, to] = match
  if (from === '' && to === '') return null
  if (from === '') {
    const length = Number(to)
    if (length === 0) return 'invalid'
    return size === 0 ? 'invalid' : { start: Math.max(0, size - length), end: size - 1 }
  }
  const start = Number(from)
  const end = to === '' ? size - 1 : Math.min(Number(to), size - 1)
  if (start >= size || end < start) return 'invalid'
  return { start, end }
}

const etagOf = (row: FileRow) => `"${row.sha256}"`

function matches(header: string | undefined, etag: string): boolean {
  if (!header) return false
  return header.split(',').some((tag) => {
    const value = tag.trim().replace(/^W\//, '')
    return value === '*' || value === etag
  })
}

async function send(ctx: AppContext, files: Files, request: FastifyRequest, reply: FastifyReply, id: string) {
  const row = await files.openRow(request.actor, id)
  const etag = etagOf(row)
  const download = (request.query as { download?: string }).download !== undefined
  const inline = INLINE_TYPES.has(row.mime) && !download
  const known = matches(request.headers['if-none-match'], etag)
  const head = request.method === 'HEAD'
  const ifRange = request.headers['if-range']
  const range = head || (ifRange && ifRange !== etag) ? null : parseRange(request.headers.range, row.size_bytes)
  // Opened before the first header is set: an error must not be sent with the type, name and tag of the file.
  const stream =
    known || head || range === 'invalid' ? null : await ctx.storage.get(row.storage_key, range ?? undefined)
  reply
    .header('etag', etag)
    // Every use checks the permission again, so the browser may keep the file but must ask before using it.
    .header('cache-control', 'private, no-cache')
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', row.mime === 'application/pdf' ? CSP_PDF : CSP_SANDBOX)
    .header('cross-origin-resource-policy', 'same-origin')
    .header('accept-ranges', 'bytes')
  if (known) return reply.status(304).send()

  reply
    .header('content-type', row.mime.startsWith('text/') ? `${row.mime}; charset=utf-8` : row.mime)
    .header('content-disposition', contentDisposition(inline ? 'inline' : 'attachment', row.name))
  if (range === 'invalid') return reply.status(416).header('content-range', `bytes */${row.size_bytes}`).send()
  if (range)
    return reply
      .status(206)
      .header('content-range', `bytes ${range.start}-${range.end}/${row.size_bytes}`)
      .header('content-length', range.end - range.start + 1)
      .send(stream)
  return reply.header('content-length', row.size_bytes).send(stream ?? undefined)
}

export async function fileRoutes(api: Api, ctx: AppContext, files: Files): Promise<void> {
  const limit = ctx.config.MAX_UPLOAD_MB * 1024 * 1024

  // Multipart only for the upload routes, in their own scope, so that other modules are not affected.
  await api.register(async (scope) => {
    const upload = scope as unknown as Api
    await upload.register(multipart, {
      // The parser cuts a file at this size without an error; one byte more lets `store` see that it is too large.
      limits: { files: 1, fields: 10, parts: 20, fileSize: limit + 1, fieldSize: 10_000, headerPairs: 200 },
    })
    const handle = async (request: FastifyRequest, pageId: string) => {
      const length = Number(request.headers['content-length'])
      // The form adds a little around the file; this refuses clearly larger uploads before reading them.
      if (Number.isFinite(length) && length > limit + 64 * 1024)
        throw new AppError('too_large', `The file is larger than ${ctx.config.MAX_UPLOAD_MB} MB.`)
      if (!request.isMultipart()) throw new AppError('unsupported_type', 'Send the file as multipart/form-data.')
      const part = await request.file()
      if (!part) throw badRequest('The request contains no file.')
      return files.store(request.actor, {
        pageId,
        name: part.filename,
        mime: part.mimetype,
        body: part.file,
      })
    }
    upload.post(
      '/files',
      { schema: { querystring: z.object({ pageId: Id }), response: { 201: FileInfo } } },
      async (request, reply) => reply.status(201).send(await handle(request, request.query.pageId)),
    )
    upload.post(
      '/pages/:id/files',
      { schema: { params: z.object({ id: Id }), response: { 201: FileInfo } } },
      async (request, reply) => reply.status(201).send(await handle(request, request.params.id)),
    )
  })

  const query = z.object({ download: z.string().optional() })
  api.get('/files/:id', { schema: { params: z.object({ id: Id }), querystring: query } }, (request, reply) =>
    send(ctx, files, request, reply, request.params.id),
  )
  api.get(
    '/files/:id/:name',
    { schema: { params: z.object({ id: Id, name: z.string() }), querystring: query } },
    (request, reply) => send(ctx, files, request, reply, request.params.id),
  )
}
