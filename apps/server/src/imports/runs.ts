import {
  type Checkpoint,
  type CheckpointStore,
  cleanDeep,
  emptyCounts,
  loadImporter,
  type ProgressUpdate,
} from '@twigpage/importers'
import type { ImportRun } from '@twigpage/schema/api'
import type { Selectable } from 'kysely'
import { sql } from 'kysely'
import { z } from 'zod'
import { systemActor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import type { ImportRunsTable } from '../db/types.ts'
import { importFetch } from './fetch.ts'
import { ServerTarget } from './target.ts'

export const RUN_JOB = 'imports.run'
export const RESUME_JOB = 'imports.resume'
/** A worker renews its lease well before this runs out; a run with an expired lease lost its worker. */
export const LEASE_SECONDS = 120
/** Checkpoints can be large (every object of the source); between phases they are written at most this often. */
const CHECKPOINT_INTERVAL_MS = 5_000

export type RunRow = Selectable<ImportRunsTable>

export const RunOptions = z.object({
  spaceId: z.string(),
  parentId: z.string().nullable(),
  roots: z.array(z.string()),
})
export type RunOptions = z.infer<typeof RunOptions>

export const tokenPurpose = (runId: string) => `import:${runId}`

export function toApiRun(row: RunRow): ImportRun {
  return {
    id: row.id,
    source: row.source,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
    step: row.step,
    counts: { ...emptyCounts(), ...row.counts },
    problems: row.problems as ImportRun['problems'],
    error: row.error,
  }
}

/** The address of a source's API: its default, or a replacement from `IMPORT_API_URLS` (tests, proxies). */
export function apiUrlFor(ctx: AppContext, source: string, fallback: string): string {
  for (const entry of ctx.config.IMPORT_API_URLS) {
    const at = entry.indexOf('=')
    if (at > 0 && entry.slice(0, at).trim() === source) return entry.slice(at + 1).trim()
  }
  return fallback
}

/** Ended by the cancel route: the run stops at its next step and keeps what it imported so far. */
class Cancelled extends Error {}

/**
 * Takes the run for this worker, unless another worker holds a valid lease or it has ended. Queued runs start, running
 * runs whose worker died continue from their checkpoint.
 */
async function claim(ctx: AppContext, runId: string): Promise<RunRow | null> {
  const row = await ctx.db
    .updateTable('import_runs')
    .set({ status: 'running', lease_until: sql`now() + make_interval(secs => ${LEASE_SECONDS})` })
    .where('id', '=', runId)
    .where('status', 'in', ['queued', 'running'])
    .where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<', sql<Date>`now()`)]))
    .returningAll()
    .executeTakeFirst()
  return row ?? null
}

/** Extends the lease; false when the run was cancelled meanwhile. */
async function renew(
  ctx: AppContext,
  runId: string,
  extra: Partial<Record<'step' | 'counts' | 'problems' | 'checkpoint', string>> = {},
) {
  const row = await ctx.db
    .updateTable('import_runs')
    .set({ ...extra, lease_until: sql`now() + make_interval(secs => ${LEASE_SECONDS})` })
    .where('id', '=', runId)
    .where('status', '=', 'running')
    .returning('id')
    .executeTakeFirst()
  return row !== undefined
}

async function finish(
  ctx: AppContext,
  runId: string,
  status: 'succeeded' | 'failed' | 'cancelled',
  error: string | null,
): Promise<void> {
  // The token and the checkpoint (which may hold content of the source) are deleted with the end of the run.
  await ctx.db
    .updateTable('import_runs')
    .set({
      status: sql`case when status = 'cancelled' then 'cancelled' else ${status} end`,
      error,
      token: null,
      checkpoint: null,
      lease_until: null,
      finished_at: sql`coalesce(finished_at, now())`,
      step: status === 'succeeded' ? 'Done' : sql`step`,
    })
    .where('id', '=', runId)
    .execute()
}

class RunCheckpoints implements CheckpointStore {
  #lastWrite = 0
  #lastPhase: unknown = null

  readonly ctx: AppContext
  readonly runId: string
  readonly cancel: () => void

  constructor(ctx: AppContext, runId: string, cancel: () => void) {
    this.ctx = ctx
    this.runId = runId
    this.cancel = cancel
  }

  async load(): Promise<Checkpoint | null> {
    const row = await this.ctx.db
      .selectFrom('import_runs')
      .select('checkpoint')
      .where('id', '=', this.runId)
      .executeTakeFirst()
    return (row?.checkpoint as Checkpoint | null | undefined) ?? null
  }

  async save(checkpoint: Checkpoint): Promise<void> {
    const phase = checkpoint.progress['phase']
    // A lost checkpoint only repeats work (objects are found again by their source id); phases are always kept.
    if (phase === this.#lastPhase && Date.now() - this.#lastWrite < CHECKPOINT_INTERVAL_MS) return
    this.#lastPhase = phase
    this.#lastWrite = Date.now()
    if (!(await renew(this.ctx, this.runId, { checkpoint: jsonText(checkpoint) }))) this.cancel()
  }
}

/**
 * The job: runs one import from its checkpoint to the end. Stopping the server aborts `signal`; the run then keeps its
 * state and the next worker continues it. Problems and counts are written along the way, so the progress is visible.
 */
export async function runImportJob(ctx: AppContext, runId: string, signal: AbortSignal): Promise<void> {
  const run = await claim(ctx, runId)
  if (!run) return
  const importer = await loadImporter(run.source)
  const options = RunOptions.safeParse(run.options)
  if (!importer || !options.success || !run.token || !run.created_by) {
    await finish(
      ctx,
      runId,
      'failed',
      importer ? 'The run lost its settings or its access token.' : `Unknown source ${run.source}.`,
    )
    return
  }
  const token = ctx.secrets.open(run.token, tokenPurpose(runId))
  const controller = new AbortController()
  const cancel = () => controller.abort(new Cancelled('The import was cancelled.'))
  const stop = () => controller.abort(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  const keepAlive = setInterval(
    () => {
      renew(ctx, runId).then(
        (alive) => alive || cancel(),
        (error: unknown) => ctx.log.warn({ err: error, runId }, 'Renewing the import lease failed'),
      )
    },
    (LEASE_SECONDS * 1000) / 4,
  )
  const apiUrl = apiUrlFor(ctx, run.source, importer.apiUrl)
  const maxFileBytes = ctx.config.MAX_UPLOAD_MB * 1024 * 1024
  try {
    await importer.run({
      token,
      target: new ServerTarget({
        ctx,
        actor: systemActor('Import'),
        startedBy: run.created_by,
        system: run.source,
        spaceId: options.data.spaceId,
        parentId: options.data.parentId,
      }),
      checkpoints: new RunCheckpoints(ctx, runId, cancel),
      roots: options.data.roots,
      fetch: importFetch({ allow: ctx.config.OUTBOUND_ALLOW, apiUrl, maxBytes: maxFileBytes }),
      apiUrl,
      maxFileBytes,
      ...(ctx.config.IMPORT_REQUESTS_PER_SECOND > 0
        ? { requestsPerSecond: ctx.config.IMPORT_REQUESTS_PER_SECOND }
        : {}),
      signal: controller.signal,
      onProgress: async (update: ProgressUpdate) => {
        const alive = await renew(ctx, runId, {
          step: update.step,
          counts: jsonText(update.counts),
          problems: jsonText(update.problems),
        })
        if (!alive) cancel()
      },
    })
    await finish(ctx, runId, 'succeeded', null)
  } catch (error) {
    if (controller.signal.reason instanceof Cancelled) await finish(ctx, runId, 'cancelled', null)
    else if (signal.aborted) {
      // The server stops: the next start continues from the checkpoint.
      await ctx.db.updateTable('import_runs').set({ lease_until: null }).where('id', '=', runId).execute()
    } else {
      ctx.log.warn({ err: error, runId }, 'Import failed')
      await finish(ctx, runId, 'failed', errorText(error))
    }
  } finally {
    clearInterval(keepAlive)
    signal.removeEventListener('abort', stop)
  }
}

/** Runs that wait or lost their worker get a job again. Runs every minute, so a restart picks them up soon. */
export async function resumeRuns(ctx: AppContext): Promise<number> {
  const rows = await ctx.db
    .selectFrom('import_runs')
    .select('id')
    .where('status', 'in', ['queued', 'running'])
    .where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<', sql<Date>`now()`)]))
    .execute()
  for (const row of rows) await ctx.jobs.enqueue(RUN_JOB, { runId: row.id }, { key: `import:${row.id}` })
  return rows.length
}

/** Days that a finished run stays in the list, and the number of runs that stay in any case. */
const RUN_DAYS = 90
const RUNS_KEPT = 20

/** Daily: removes the records of old runs. What they imported, and how it is found again, is kept elsewhere. */
export async function removeOldRuns(ctx: AppContext): Promise<void> {
  await sql`
    delete from import_runs where finished_at < now() - make_interval(days => ${RUN_DAYS})
      and id not in (select id from import_runs order by created_at desc limit ${RUNS_KEPT})`.execute(ctx.db)
}

/**
 * JSON for a jsonb column. The checkpoint holds titles of the source as they came, and jsonb refuses NUL and lone
 * surrogates in them; the same cleaning as for everything the import writes makes them storable.
 */
const jsonText = (value: unknown): string => JSON.stringify(cleanDeep(value))

/** What the report shows. Messages of the importers and the server name no secrets; the length is limited anyway. */
function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, 1000) || 'The import failed.'
}
