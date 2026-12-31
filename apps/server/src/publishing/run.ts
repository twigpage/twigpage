import { type SiteFile, type SiteResult, type UploadTarget, upload } from '@twigpage/publisher'
import type { PublishTarget } from '@twigpage/schema/api'
import { sql } from 'kysely'
import type { AppContext } from '../core/context.ts'
import { STILL_ONLINE } from '../core/events.ts'
import { newId } from '../core/ids.ts'
import type { Note } from '../core/telemetry.ts'
import type { SiteBuilder } from './build.ts'
import { type Collected, collect } from './collect.ts'
import { type FileCache, fileProvider } from './files.ts'
import { oldTargets } from './old-targets.ts'
import { actor, cleanOldTargets, emptyTarget, openPlace, placeOf, targetName } from './removal.ts'
import { fileListCodec, type SiteRow, siteConfig } from './sites.ts'
import { explain, PublishError } from './targets.ts'

export const RUN_JOB = 'publish.run'
export interface RunJob {
  siteId: string
  /** Only removes files at earlier targets; the site itself needs no run. */
  cleanUp?: boolean
}

/** First argument of the advisory locks of publishing; the second is the hashed site id. */
const LOCK_SPACE = 7_318_240

/** Errors that start like this are worth another attempt later; see `explain`. */
export const UNREACHABLE = 'The target cannot be reached'
const INTERRUPTED = 'The run was interrupted, for example because the server stopped. The next run repeated it.'

/** Shared by all runs of one application. */
export interface Publishing {
  builder: SiteBuilder
  cache: FileCache
  /** Times of the first and the last change per site since its last run started, for combining changes. */
  changes: Map<string, { first: number; last: number }>
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Runs `task` while holding the site's lock, or returns 'busy' when another run of the site is active, in this process
 * or another one. The lock belongs to a database session, so it ends with a crashed process. `check` throws once the
 * lock is lost; call it before every step that must not happen twice.
 */
export async function withSiteLock(
  ctx: AppContext,
  siteId: string,
  task: (check: () => Promise<void>) => Promise<void>,
): Promise<'done' | 'busy'> {
  const client = await ctx.pool.connect()
  let lost = false
  const onError = () => {
    lost = true
  }
  client.on('error', onError)
  try {
    const { rows } = await client.query<{ ok: boolean }>('select pg_try_advisory_lock($1, hashtext($2)) as ok', [
      LOCK_SPACE,
      siteId,
    ])
    if (!rows[0]?.ok) return 'busy'
    try {
      // Parallel transfers share one check: a connection runs one query at a time.
      let checking: Promise<unknown> | null = null
      await task(async () => {
        if (!lost) {
          checking ??= client
            .query('select 1')
            .catch(onError)
            .finally(() => {
              checking = null
            })
          await checking
        }
        if (lost) throw new PublishError('The run lost its database connection and stopped; the next run repeats it.')
      })
    } finally {
      if (!lost) await client.query('select pg_advisory_unlock($1, hashtext($2))', [LOCK_SPACE, siteId]).catch(onError)
    }
    return 'done'
  } finally {
    client.off('error', onError)
    client.release(lost)
  }
}

/** Runs the site unless another run of it is active. A run left as `running` by a crashed process is repeated. */
export function runSite(ctx: AppContext, publishing: Publishing, siteId: string): Promise<'done' | 'busy'> {
  return withSiteLock(ctx, siteId, (check) => runLocked(ctx, publishing, siteId, check))
}

/** Tries again to remove the files at the earlier targets of a site. Returns whether one of them is done. */
export async function cleanUpSite(ctx: AppContext, siteId: string): Promise<boolean> {
  let done = false
  // When the site is busy, its run or the next sweep does it.
  await withSiteLock(ctx, siteId, async (check) => {
    const site = await ctx.db.selectFrom('publish_sites').selectAll().where('id', '=', siteId).executeTakeFirst()
    if (site) done = (await cleanOldTargets(ctx, site, { check, force: false })).cleaned > 0
  })
  return done
}

async function runLocked(ctx: AppContext, publishing: Publishing, siteId: string, check: () => Promise<void>) {
  const { db } = ctx
  const site = await db.selectFrom('publish_sites').selectAll().where('id', '=', siteId).executeTakeFirst()
  if (!site) return
  // Nobody else runs this site now: a run still marked as running belongs to a process that has gone.
  const interrupted = await db
    .updateTable('publish_runs')
    .set({ status: 'failed', error: INTERRUPTED, finished_at: new Date() })
    .where('site_id', '=', siteId)
    .where('status', '=', 'running')
    .returning('id')
    .execute()
  const queued = await db
    .selectFrom('publish_runs')
    .selectAll()
    .where('site_id', '=', siteId)
    .where('status', '=', 'queued')
    .orderBy('created_at')
    .execute()
  if (!site.enabled) {
    if (queued.length)
      await db
        .updateTable('publish_runs')
        .set({ status: 'failed', error: 'The site is disabled.', finished_at: new Date() })
        .where(
          'id',
          'in',
          queued.map((run) => run.id),
        )
        .execute()
    return
  }
  if (site.published >= site.wanted && queued.length === 0 && interrupted.length === 0) return

  const handled = site.wanted
  publishing.changes.delete(siteId)
  const full = queued.some((run) => run.full_upload)
  const runId = queued[0]?.id ?? newId()
  // Runs asked for while none was active are all served by this one.
  if (queued.length > 1)
    await db
      .deleteFrom('publish_runs')
      .where(
        'id',
        'in',
        queued.slice(1).map((run) => run.id),
      )
      .execute()
  const started = { status: 'running' as const, started_at: new Date(), wanted: handled, full_upload: full }
  if (queued[0]) await db.updateTable('publish_runs').set(started).where('id', '=', runId).execute()
  else
    await db
      .insertInto('publish_runs')
      .values({ id: runId, site_id: siteId, ...started })
      .execute()

  const warnings: string[] = interrupted.length ? ['Repeats a run that was interrupted.'] : []
  const run = { site, runId, wanted: handled, full, asked: queued.length > 0, warnings, check }
  await ctx.telemetry.step({ kind: 'publish.run', details: { siteId } }, (note) => publish(ctx, publishing, run, note))
}

interface Run {
  site: SiteRow
  runId: string
  /** The state of the site this run brings to the target. */
  wanted: number
  full: boolean
  /** A person asked for it, so everything that failed before is tried again. */
  asked: boolean
  warnings: string[]
  check: () => Promise<void>
}

async function publish(ctx: AppContext, publishing: Publishing, run: Run, note: Note): Promise<void> {
  const { site, runId, wanted, warnings, check } = run
  const siteId = site.id
  let withdrawn: string | null = null
  /** A part of the run, as a step of the trace. */
  const part = <T>(name: 'collect' | 'build' | 'upload', work: () => Promise<T>): Promise<T> =>
    ctx.telemetry.step({ kind: 'publish.part', name }, work)
  try {
    const times = { collect: 0, build: 0, upload: 0 }
    let mark = performance.now()
    const lap = (step: keyof typeof times) => {
      const now = performance.now()
      times[step] = Math.round(now - mark)
      mark = now
    }
    const collected = await part('collect', () => collect(ctx, site))
    lap('collect')
    let result: Built = { files: [], pages: [], warnings: [] }
    if ('withdrawn' in collected) {
      withdrawn = collected.withdrawn
      warnings.unshift(withdrawn)
      // There is no new site to wait for: earlier targets are emptied first, also if the present one cannot be reached.
      warnings.push(...(await cleanOldTargets(ctx, site, { check, force: run.asked })).problems)
    } else {
      warnings.push(...collected.warnings)
      result = await part('build', () => build(ctx, publishing, site, collected))
      for (const warning of result.warnings) if (!warnings.includes(warning)) warnings.push(warning)
    }
    lap('build')
    const uploaded = await part('upload', () => uploadWithRetries(ctx, run, result.files))
    // Only now, so that visitors always find the site at one of its places.
    if (!withdrawn) warnings.push(...(await cleanOldTargets(ctx, uploaded.site, { check, force: run.asked })).problems)
    lap('upload')
    await check()
    await ctx.transaction(actor, async (tx) => {
      await tx.db
        .updateTable('publish_runs')
        .set({
          status: 'succeeded',
          finished_at: new Date(),
          pages: result.pages.length,
          uploaded: uploaded.uploaded,
          deleted: uploaded.deleted,
          warnings: JSON.stringify(warnings),
        })
        .where('id', '=', runId)
        .execute()
      await savePaths(tx.db, siteId, result.pages)
      await sql`update publish_sites set published = greatest(published, ${wanted}) where id = ${siteId}::uuid`.execute(
        tx.db,
      )
      await tx.emit('publish.finished', { siteId, runId, succeeded: true })
    })
    note({ pages: result.pages.length, uploaded: uploaded.uploaded, deleted: uploaded.deleted })
    ctx.log.info(
      { siteId, runId, pages: result.pages.length, uploaded: uploaded.uploaded, deleted: uploaded.deleted, ms: times },
      'Site published',
    )
  } catch (error) {
    const explained = explain(error)
    const message = [explained.message, ...(await stillOnline(ctx, siteId, withdrawn))].join(' ')
    note({ failed: explained.retry ? 'unreachable' : 'failed' })
    ctx.log.warn({ siteId, runId, err: error }, 'Publishing failed')
    await ctx.transaction(actor, async (tx) => {
      await tx.db
        .updateTable('publish_runs')
        .set({
          status: 'failed',
          finished_at: new Date(),
          error: message,
          warnings: JSON.stringify(warnings),
        })
        .where('id', '=', runId)
        .execute()
      await tx.emit('publish.finished', { siteId, runId, succeeded: false })
    })
  }
}

type Built = Pick<SiteResult, 'files' | 'pages' | 'warnings'>

function build(ctx: AppContext, publishing: Publishing, site: SiteRow, collected: Collected): Promise<Built> {
  const config = siteConfig(site)
  return publishing.builder.build(
    {
      site: collected.settings,
      pages: collected.pages,
      databaseViews: collected.databaseViews,
      userNames: collected.userNames,
      // The list on the target is the only record of what lies there; the build does not need it.
      previousManifest: null,
    },
    fileProvider(ctx, publishing.cache, collected.accessRoot, collected.pageIds, [
      config.logoFileId,
      config.faviconFileId,
    ]),
    ctx.config.CHROMIUM_PATH,
  )
}

/** What a failed run leaves online against expectation, for its error. */
async function stillOnline(ctx: AppContext, siteId: string, withdrawn: string | null): Promise<string[]> {
  if (withdrawn) return [`${STILL_ONLINE}: ${withdrawn}`]
  const places = (await oldTargets(ctx.db, siteId)).map((row) => targetName(row.target as unknown as PublishTarget))
  return places.length ? [`The site stays online at ${places.join(' and ')} until a run succeeds.`] : []
}

/** Keeps every address a page ever had; the current one is marked, the others become redirects. */
async function savePaths(
  db: AppContext['db'],
  siteId: string,
  pages: readonly { pageId: string; path: string; url: string }[],
): Promise<void> {
  for (let i = 0; i < pages.length; i += 1000) {
    const chunk = pages.slice(i, i + 1000)
    await sql`
      insert into publish_paths (site_id, page_id, path, url, current)
      select ${siteId}::uuid, p.page_id, p.path, p.url, true
      from unnest(${chunk.map((p) => p.pageId)}::uuid[], ${chunk.map((p) => p.path)}::text[], ${chunk.map((p) => p.url)}::text[])
        as p(page_id, path, url)
      on conflict (site_id, path) do update set
        url = excluded.url,
        current = true,
        -- The order of a page's addresses is the order in which it got them.
        created_at = case when publish_paths.current and publish_paths.page_id = excluded.page_id
          then publish_paths.created_at else now() end,
        page_id = excluded.page_id`.execute(db)
  }
  await sql`update publish_paths set current = false where site_id = ${siteId}::uuid and current
    and not (path = any(${pages.map((p) => p.path)}::text[]))`.execute(db)
}

/**
 * Opens the target that the site has now and notes that it is in use: from here on a change of the target leaves
 * files behind. Null: the target changed at this very moment.
 */
async function openSite(
  ctx: AppContext,
  siteId: string,
  check: () => Promise<void>,
): Promise<{ site: SiteRow; target: UploadTarget } | null> {
  const found = await ctx.db.selectFrom('publish_sites').selectAll().where('id', '=', siteId).executeTakeFirst()
  if (!found) throw new PublishError('The site has been deleted.')
  const target = await openPlace(ctx, placeOf(found), check)
  const site = await ctx.db
    .updateTable('publish_sites')
    .set({ target_used: true })
    .where('id', '=', siteId)
    .where(sql<boolean>`config -> 'target' = ${JSON.stringify(siteConfig(found).target)}::jsonb`)
    .returningAll()
    .executeTakeFirst()
  if (site) return { site, target }
  await target.close()
  return null
}

/**
 * Brings the files to the target; no files: empties it. Network failures are tried again after a while, and the
 * manifest on the target lets each attempt resume.
 */
async function uploadWithRetries(
  ctx: AppContext,
  { site: { id: siteId }, full, asked, check }: Run,
  files: SiteFile[],
) {
  const base = ctx.config.PUBLISH_RETRY_SECONDS * 1000
  const delays = [base, base * 3]
  for (let attempt = 0; ; attempt++) {
    let target: UploadTarget | null = null
    try {
      const opened = await openSite(ctx, siteId, check)
      if (!opened) continue
      const { site } = opened
      target = opened.target
      if (files.length === 0) return { site, uploaded: 0, deleted: await emptyTarget(ctx, target) }
      // Files of an earlier target inside or around this one have to go first, or they would take new ones along.
      const { cleaned, problems } = await cleanOldTargets(ctx, site, { check, force: asked, overlapping: true })
      if (problems.length) throw new PublishError(problems.join(' '))
      // The target keeps the list of its files (`.twigpage-manifest.json`); a new or emptied target gets everything.
      const result = await upload(target, files, null, { full: full || cleaned > 0, codec: fileListCodec(ctx) })
      return { site, uploaded: result.uploaded, deleted: result.deleted }
    } catch (error) {
      const explained = explain(error)
      if (!explained.retry || attempt >= delays.length) throw explained
      ctx.log.warn({ siteId, attempt: attempt + 1, err: error }, 'Upload failed; trying again')
      await sleep(delays[attempt]!)
    } finally {
      await target?.close().catch(() => {})
    }
  }
}
