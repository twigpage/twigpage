import {
  BlockId,
  ContentFormat,
  CreateVersion,
  cursorPage,
  EditContent,
  EditResult,
  Id,
  MoveBlocksToPage,
  Ok,
  PageContent,
  PageVersion,
  RenameVersion,
} from '@twigpage/schema/api'
import { COLLAB_REASONS } from '@twigpage/schema/editor'
import { z } from 'zod'
import type { AppContext } from '../core/context.ts'
import type { Routes } from '../core/routes.ts'
import type { DocService } from '../core/services.ts'
import { requirePage } from '../permissions/index.ts'
import { Docs } from './service.ts'
import { listVersions, requireVersion, toVersion, versionRow } from './versions.ts'

/** Page content: live editing (`/collab`), saving, agent edits, versions. */

const instances = new WeakMap<AppContext, Docs>()

export function createDocService(ctx: AppContext): DocService {
  const docs = new Docs(ctx)
  instances.set(ctx, docs)
  ctx.telemetry.gauge('documents', () => docs.live.hocuspocus.documents.size)
  ctx.telemetry.gauge('connections', () => docs.connections.count)
  return docs
}

const IdParams = z.object({ id: Id })

export const routes: Routes = (api, ctx) => {
  const docs = instances.get(ctx)
  // A test may replace the service; then this module has nothing to serve.
  if (!docs || ctx.docs !== docs) return

  docs.connections.attach(api.server)
  api.addHook('preClose', async () => docs.beginShutdown())

  // Permission changes reach open connections at once.
  ctx.bus.on('access.changed', async (event) => {
    const users = event.data.userIds ? new Set(event.data.userIds) : null
    await docs.connections.recheck((live) => users === null || users.has(live.actor.userId ?? ''))
  })
  ctx.bus.on('page.moved', async () => docs.connections.recheck(() => true))
  ctx.bus.on('page.deleted', async (event) =>
    docs.connections.closePages([event.data.pageId, ...event.data.pageIds], COLLAB_REASONS.deleted),
  )
  ctx.bus.on('page.purged', async (event) => {
    docs.live.purge(event.data.pageIds)
    docs.connections.closePages(event.data.pageIds, COLLAB_REASONS.deleted)
  })

  ctx.jobs.define('docs.versions', () => docs.autoVersions(), { schedule: '* * * * *', retryLimit: 0 })
  ctx.jobs.define(
    'docs.rederive',
    async () => {
      await docs.rederive()
    },
    { schedule: '17 * * * *', retryLimit: 0 },
  )

  api.get(
    '/pages/:id/content',
    {
      schema: {
        params: IdParams,
        querystring: z.object({
          format: ContentFormat.default('markdown'),
          section: BlockId.optional().describe(
            'Id of a heading, or its text if only one heading has it: only it and what follows up to the next one.',
          ),
        }),
        response: { 200: PageContent },
      },
    },
    (request) => docs.read(request.actor, request.params.id, request.query.format, request.query.section),
  )

  api.post(
    '/pages/:id/edits',
    { schema: { params: IdParams, body: EditContent, response: { 200: EditResult } } },
    (request) => docs.edit(request.actor, request.params.id, request.body.operations),
  )

  api.post(
    '/pages/:id/move-blocks',
    { schema: { params: IdParams, body: MoveBlocksToPage, response: { 200: Ok } } },
    async (request) => {
      await docs.moveBlocks(request.actor, request.params.id, request.body.blockIds, request.body.targetPageId)
      return { ok: true as const }
    },
  )

  api.get(
    '/pages/:id/versions',
    {
      schema: {
        params: IdParams,
        querystring: z.object({
          cursor: z.string().max(200).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
        response: { 200: cursorPage(PageVersion) },
      },
    },
    async (request) => {
      await requirePage(ctx.db, request.actor, request.params.id, 'view')
      return listVersions(ctx, request.params.id, request.query.cursor ?? null, request.query.limit)
    },
  )

  api.post(
    '/pages/:id/versions',
    { schema: { params: IdParams, body: CreateVersion, response: { 200: PageVersion } } },
    async (request) => {
      await requirePage(ctx.db, request.actor, request.params.id, 'edit')
      const id = await docs.live.exclusive([request.params.id], () =>
        docs.saveVersionNow(request.params.id, 'named', request.body.name, request.actor),
      )
      return toVersion(ctx, await versionRow(ctx.db, id))
    },
  )

  api.patch(
    '/versions/:id',
    { schema: { params: IdParams, body: RenameVersion, response: { 200: PageVersion } } },
    async (request) => {
      const version = await requireVersion(ctx.db, request.actor, request.params.id, 'edit')
      await ctx.transaction(request.actor, async (tx) => {
        await tx.db.updateTable('page_versions').set({ name: request.body.name }).where('id', '=', version.id).execute()
        await tx.emit('versions.changed', { pageId: version.page_id })
      })
      return toVersion(ctx, await versionRow(ctx.db, version.id))
    },
  )

  api.get(
    '/versions/:id/content',
    {
      schema: {
        params: IdParams,
        querystring: z.object({ format: ContentFormat.default('markdown') }),
        response: { 200: PageContent },
      },
    },
    async (request) => {
      const version = await requireVersion(ctx.db, request.actor, request.params.id, 'view')
      return docs.render(
        request.actor,
        version.page_id,
        version.title,
        new Uint8Array(version.ydoc),
        request.query.format,
      )
    },
  )

  api.get('/versions/:id/ydoc', { schema: { params: IdParams } }, async (request, reply) => {
    const version = await requireVersion(ctx.db, request.actor, request.params.id, 'view')
    // A version never changes, but access to it can end: the browser asks every time (after the check above) and
    // gets a 304 for what it has, so nothing stays readable from the cache after sign-out or a withdrawn grant.
    const etag = `"${version.id}"`
    reply.header('cache-control', 'private, no-cache').header('etag', etag)
    if (request.headers['if-none-match'] === etag) return reply.status(304).send()
    return reply.type('application/octet-stream').send(version.ydoc)
  })

  api.post('/versions/:id/restore', { schema: { params: IdParams, response: { 200: Ok } } }, async (request) => {
    await docs.restore(request.actor, request.params.id)
    return { ok: true as const }
  })
}
