import { randomBytes } from 'node:crypto'
import {
  cursorPage,
  DeletePublishSite,
  HostKey,
  Id,
  Ok,
  PagePublishing,
  PublishRun,
  PublishSite,
  type PublishTarget,
  PublishTestResult,
  ReadHostKey,
  RunPublishSite,
  SavePublishSite,
  TestPublishTarget,
  UpdatePublishSite,
} from '@twigpage/schema/api'
import { sql } from 'kysely'
import { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { badRequest, conflict, notFound } from '../core/errors.ts'
import { newId } from '../core/ids.ts'
import type { Routes } from '../core/routes.ts'
import { requireAdmin, requirePage } from '../permissions/index.ts'
import { SiteBuilder } from './build.ts'
import { FileCache } from './files.ts'
import { removeOldRuns } from './history.ts'
import { oldTargets } from './old-targets.ts'
import { pagePublishing } from './page.ts'
import { openPlace, placeOf, removeEverything, targetName } from './removal.ts'
import { cleanUpSite, type Publishing, RUN_JOB, type RunJob, runSite, withSiteLock } from './run.ts'
import {
  createSite,
  findSite,
  NEXT_STATE,
  newKey,
  type SiteRow,
  siteConfig,
  toRun,
  toSite,
  updateSite,
} from './sites.ts'
import { explain, readHostKey } from './targets.ts'
import { CONSUME_JOB, CONSUMER, consume, enqueueCleanUp, RELEVANT, sweep, waitBeforeRun } from './triggers.ts'

export { CONSUMER }
export const SWEEP_JOB = 'publish.sweep'
export const CACHE_JOB = 'publish.cache'
export const HISTORY_JOB = 'publish.history'

const Params = z.object({ id: Id })
const RunsQuery = z.object({
  cursor: Id.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
})

/** Queues a run that starts at once, for a person who asked for it. */
async function queueRun(ctx: AppContext, actor: Actor, siteId: string, full: boolean) {
  // A site that waited for its key to be put on the server counts as published once this run succeeds.
  await ctx.db
    .updateTable('publish_sites')
    .set({ wanted: sql<number>`greatest(wanted, 1)` })
    .where('id', '=', siteId)
    .execute()
  const run = await ctx.db
    .insertInto('publish_runs')
    .values({ id: newId(), site_id: siteId, status: 'queued', full_upload: full, requested_by: actor.userId })
    .returningAll()
    .executeTakeFirstOrThrow()
  await ctx.jobs.enqueue(RUN_JOB, { siteId } satisfies RunJob, { key: `site:${siteId}:now` })
  return run
}

async function deleteSite(ctx: AppContext, actor: Actor, site: SiteRow, filesRemoved: boolean): Promise<void> {
  const places = [
    ...(site.target_used ? [siteConfig(site).target] : []),
    ...(await oldTargets(ctx.db, site.id)).map((row) => row.target as unknown as PublishTarget),
  ]
  await ctx.transaction(actor, async (tx) => {
    await tx.db.deleteFrom('publish_sites').where('id', '=', site.id).execute()
    await tx.audit(
      'publish.site_deleted',
      { kind: 'publish_site', id: site.id },
      { name: site.name, filesRemoved, ...(filesRemoved ? {} : { filesLeftAt: places.map(targetName) }) },
    )
  })
}

/**
 * Deletes a site with its files. The site is gone before its lock is free again: a run that waits for the lock would
 * put everything back online.
 */
async function deleteWithFiles(ctx: AppContext, actor: Actor, siteId: string): Promise<void> {
  const outcome = await withSiteLock(ctx, siteId, async (check) => {
    const site = await findSite(ctx.db, actor, siteId)
    let incomplete = false
    try {
      await removeEverything(ctx, site, check, () => {
        incomplete = true
      }).catch((error: unknown) => {
        throw badRequest(`The files could not be removed from the target: ${explain(error).message}`)
      })
      await deleteSite(ctx, actor, site, true)
    } catch (error) {
      // The site stays, so the next run makes it whole again.
      if (incomplete) {
        await ctx.db.updateTable('publish_sites').set({ wanted: NEXT_STATE }).where('id', '=', siteId).execute()
        await ctx.jobs.enqueue(RUN_JOB, { siteId } satisfies RunJob, { key: `site:${siteId}` })
      }
      throw error
    }
  })
  if (outcome === 'busy') throw conflict('The site is being published right now. Try again in a moment.')
}

export const routes: Routes = (api, ctx) => {
  const { db } = ctx
  const publishing: Publishing = {
    builder: new SiteBuilder(ctx.log),
    cache: new FileCache(ctx.config.PUBLISH_CACHE_FOLDER),
    changes: new Map(),
  }
  api.addHook('onClose', () => publishing.builder.close())

  ctx.jobs.define(CONSUME_JOB, async () => void (await consume(ctx, publishing)), { retryLimit: 1 })
  ctx.jobs.define(
    SWEEP_JOB,
    async () => {
      await consume(ctx, publishing)
      await sweep(ctx)
    },
    { schedule: '* * * * *', retryLimit: 1 },
  )
  ctx.jobs.define(CACHE_JOB, async () => void (await publishing.cache.cleanUp(14)), { schedule: '41 4 * * *' })
  ctx.jobs.define(HISTORY_JOB, () => removeOldRuns(ctx), { schedule: '47 4 * * *' })
  ctx.jobs.define<RunJob>(
    RUN_JOB,
    async ({ siteId, cleanUp }) => {
      // With an earlier target out of the way, a run that it stopped can go on.
      if (cleanUp && !(await cleanUpSite(ctx, siteId))) return
      const later = (seconds: number) =>
        ctx.jobs.enqueue(RUN_JOB, { siteId } satisfies RunJob, { key: `site:${siteId}`, delaySeconds: seconds })
      const wait = waitBeforeRun(ctx, publishing, siteId)
      if (wait > 0) return later(wait)
      if ((await runSite(ctx, publishing, siteId)) === 'busy')
        return later(Math.max(2, ctx.config.PUBLISH_DELAY_SECONDS))
      // Changes that arrived during the run, or runs asked for meanwhile, get the next one.
      const site = await db
        .selectFrom('publish_sites')
        .select(['wanted', 'published', 'enabled'])
        .where('id', '=', siteId)
        .executeTakeFirst()
      const asked = await db
        .selectFrom('publish_runs')
        .select('id')
        .where('site_id', '=', siteId)
        .where('status', '=', 'queued')
        .executeTakeFirst()
      if (site?.enabled && (site.wanted > site.published || asked)) {
        const run = await db
          .selectFrom('publish_runs')
          .select('status')
          .where('site_id', '=', siteId)
          .orderBy('created_at', 'desc')
          .executeTakeFirst()
        // After a failure the next change or the sweep tries again, not this loop.
        if (run?.status !== 'failed' || asked) await later(ctx.config.PUBLISH_DELAY_SECONDS)
      }
    },
    // A crash inside a run is repeated by the sweep; failed uploads are retried inside the run.
    { concurrency: 2, retryLimit: 1, retryDelaySeconds: 30, timeoutSeconds: 3600 },
  )
  // Only a wake-up call: the consumer reads the stored events, so nothing is lost if this is missed.
  ctx.bus.onAny(async (event) => {
    if (event.seq !== null && RELEVANT.has(event.type)) await ctx.jobs.enqueue(CONSUME_JOB, {}, { key: 'consume' })
  })

  api.get('/publish/sites', { schema: { response: { 200: z.array(PublishSite) } } }, async (request) => {
    requireAdmin(request.actor)
    const rows = await db.selectFrom('publish_sites').selectAll().orderBy('name').orderBy('id').execute()
    return Promise.all(rows.map((row) => toSite(db, request.actor, row)))
  })

  api.post(
    '/publish/sites',
    { schema: { body: SavePublishSite, response: { 201: PublishSite } } },
    async (request, reply) => {
      const row = await createSite(ctx, request.actor, request.body)
      // Starts the event cursor now if this is the first site, so that the next change is not taken for the past.
      await consume(ctx, publishing)
      // Not for an SFTP site with a key made just now: that run could only fail before the key is on the server.
      if (row.enabled && row.wanted > row.published)
        await ctx.jobs.enqueue(RUN_JOB, { siteId: row.id } satisfies RunJob, { key: `site:${row.id}` })
      return reply.status(201).send(await toSite(db, request.actor, row))
    },
  )

  api.get('/publish/sites/:id', { schema: { params: Params, response: { 200: PublishSite } } }, async (request) =>
    toSite(db, request.actor, await findSite(db, request.actor, request.params.id)),
  )

  api.patch(
    '/publish/sites/:id',
    { schema: { params: Params, body: UpdatePublishSite, response: { 200: PublishSite } } },
    async (request) => {
      const row = await updateSite(ctx, request.actor, request.params.id, request.body)
      if (row.enabled)
        await ctx.jobs.enqueue(RUN_JOB, { siteId: row.id } satisfies RunJob, {
          key: `site:${row.id}`,
          delaySeconds: ctx.config.PUBLISH_DELAY_SECONDS,
        })
      // A disabled site has no runs, but its files at an old target still go.
      else if ((await oldTargets(db, row.id)).length) await enqueueCleanUp(ctx, row.id)
      return toSite(db, request.actor, row)
    },
  )

  api.delete(
    '/publish/sites/:id',
    { schema: { params: Params, querystring: DeletePublishSite, response: { 200: Ok } } },
    async (request) => {
      const site = await findSite(db, request.actor, request.params.id)
      if (request.query.removeFiles) await deleteWithFiles(ctx, request.actor, site.id)
      else await deleteSite(ctx, request.actor, site, false)
      return { ok: true as const }
    },
  )

  api.post('/publish/sites/:id/key', { schema: { params: Params, response: { 200: PublishSite } } }, async (request) =>
    toSite(db, request.actor, await newKey(ctx, request.actor, request.params.id)),
  )

  api.post(
    '/publish/sites/:id/run',
    { schema: { params: Params, body: RunPublishSite.nullish(), response: { 201: PublishRun } } },
    async (request, reply) => {
      const site = await findSite(db, request.actor, request.params.id)
      if (!site.enabled) throw badRequest('The site is disabled. Enable it first.')
      const run = await queueRun(ctx, request.actor, site.id, request.body?.full ?? false)
      return reply.status(201).send(toRun(run))
    },
  )

  api.get(
    '/publish/sites/:id/runs',
    { schema: { params: Params, querystring: RunsQuery, response: { 200: cursorPage(PublishRun) } } },
    async (request) => {
      const site = await findSite(db, request.actor, request.params.id)
      let query = db
        .selectFrom('publish_runs')
        .selectAll()
        .where('site_id', '=', site.id)
        // Ids grow with time (UUID version 7).
        .orderBy('id', 'desc')
        .limit(request.query.limit + 1)
      if (request.query.cursor) query = query.where('id', '<', request.query.cursor)
      const rows = await query.execute()
      const page = rows.slice(0, request.query.limit)
      return {
        items: page.map(toRun),
        nextCursor: rows.length > request.query.limit ? (page.at(-1)?.id ?? null) : null,
      }
    },
  )

  api.get('/publish/runs/:id', { schema: { params: Params, response: { 200: PublishRun } } }, async (request) => {
    requireAdmin(request.actor)
    const run = await db.selectFrom('publish_runs').selectAll().where('id', '=', request.params.id).executeTakeFirst()
    if (!run) throw notFound('Run')
    return toRun(run)
  })

  api.post(
    '/publish/sites/:id/test',
    { schema: { params: Params, body: TestPublishTarget.nullish(), response: { 200: PublishTestResult } } },
    async (request) => {
      const site = await findSite(db, request.actor, request.params.id)
      const target = request.body?.target ?? siteConfig(site).target
      let hostKeyFingerprint: string | null = null
      try {
        if (target.kind === 'sftp')
          hostKeyFingerprint = (await readHostKey(target.host, target.port, ctx.config.OUTBOUND_ALLOW)).fingerprint
        const opened = await openPlace(ctx, { ...placeOf(site), target }, async () => {})
        try {
          // A file nobody else uses, written, read back and removed: proves the right to write without touching the site.
          const name = `.twigpage-check-${randomBytes(6).toString('hex')}`
          const content = new TextEncoder().encode('Twigpage checks that it may write here.\n')
          await opened.write(name, content)
          const back = await opened.read(name)
          await opened.remove(name)
          if (!back || Buffer.compare(Buffer.from(back), Buffer.from(content)) !== 0)
            return { ok: false, hostKeyFingerprint, error: 'A test file could not be read back from the target.' }
        } finally {
          await opened.close()
        }
        return { ok: true, hostKeyFingerprint, error: null }
      } catch (error) {
        return { ok: false, hostKeyFingerprint, error: explain(error).message }
      }
    },
  )

  api.post('/publish/host-key', { schema: { body: ReadHostKey, response: { 200: HostKey } } }, async (request) => {
    requireAdmin(request.actor)
    try {
      return await readHostKey(request.body.host, request.body.port, ctx.config.OUTBOUND_ALLOW)
    } catch (error) {
      throw badRequest(explain(error).message)
    }
  })

  api.get(
    '/pages/:id/publishing',
    { schema: { params: Params, response: { 200: PagePublishing } } },
    async (request) => {
      // Pages in the trash say so instead of disappearing.
      await requirePage(db, request.actor, request.params.id, 'view', { allowDeleted: true })
      const { sites } = await pagePublishing(db, request.params.id)
      return { sites }
    },
  )

  api.post(
    '/pages/:id/publishing/run',
    { schema: { params: Params, response: { 200: PagePublishing } } },
    async (request) => {
      await requirePage(db, request.actor, request.params.id, 'edit')
      const { siteIds } = await pagePublishing(db, request.params.id)
      const enabled = siteIds.length
        ? await db
            .selectFrom('publish_sites')
            .select('id')
            .where('id', 'in', siteIds)
            .where('enabled', '=', true)
            .execute()
        : []
      if (enabled.length === 0) throw badRequest('The page is not part of a published site.')
      for (const site of enabled) await queueRun(ctx, request.actor, site.id, false)
      const { sites } = await pagePublishing(db, request.params.id)
      return { sites }
    },
  )
}
