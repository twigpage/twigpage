import { sql } from 'kysely'
import type { AppContext } from '../core/context.ts'
import { STILL_ONLINE } from '../core/events.ts'
import { consumeAll, type StoredEvent } from '../core/outbox.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import { pauseAfter, sitesToCleanUp } from './old-targets.ts'
import { actor } from './removal.ts'
import { type Publishing, RUN_JOB, type RunJob, UNREACHABLE } from './run.ts'
import { NEXT_STATE } from './sites.ts'

export const CONSUMER = 'publishing'
export const CONSUME_JOB = 'publish.consume'

/**
 * Events that can change a published site. Content, title, icon, cover and "link only" arrive as page events,
 * properties of rows as `properties.changed`, views and property settings as `database.changed`, files with the
 * content that uses them.
 */
export const RELEVANT: ReadonlySet<string> = new Set([
  'page.created',
  'page.updated',
  'page.moved',
  'page.deleted',
  'page.restored',
  'page.content_changed',
  'properties.changed',
  'database.changed',
  'access.changed',
  'space.changed',
])

interface Lineage {
  id: string
  deleted: boolean
  template: boolean
  access_root: string
}

/** The page and all pages above it, nearest first, for many pages at once. */
async function lineages(db: Db, pageIds: readonly string[]): Promise<Map<string, Lineage[]>> {
  const result = new Map<string, Lineage[]>()
  if (pageIds.length === 0) return result
  const { rows } = await sql<Lineage & { start: string }>`
    with recursive up as (
      select p.id as start, p.id, p.parent_id, p.deleted_at is not null as deleted, p.is_template as template,
        p.access_root, 0 as depth
      from pages p where p.id = any(${[...new Set(pageIds)]}::uuid[])
      union all
      select up.start, p.id, p.parent_id, p.deleted_at is not null, p.is_template, p.access_root, up.depth + 1
      from pages p join up on p.id = up.parent_id where up.depth < 1000
    ) select start, id, deleted, template, access_root from up order by start, depth`.execute(db)
  for (const row of rows) {
    const list = result.get(row.start) ?? []
    list.push(row)
    result.set(row.start, list)
  }
  return result
}

/** A page that is published on the site now: everything from it up to the start page is live and shares its access. */
function publishedIn(lineage: Lineage[], rootId: string): boolean {
  const index = lineage.findIndex((row) => row.id === rootId)
  if (index === -1) return false
  const reference = lineage[index]!.access_root
  return lineage.slice(0, index + 1).every((row) => !row.deleted && !row.template && row.access_root === reference)
}

/** Below the start page in the tree, whatever its state: for changes that can add or remove pages of the site. */
const below = (lineage: Lineage[], rootId: string) => lineage.some((row) => row.id === rootId)

interface Touch {
  pageId: string
  /** Moves, deletion, restore and access changes can also take a page out of the site. */
  structural: boolean
}

/** `starts`: the start page of each site with its space. */
function touches(event: StoredEvent, starts: ReadonlyMap<string, string>): Touch[] {
  const data = event.data as Record<string, unknown>
  const id = (value: unknown) => (typeof value === 'string' ? [value] : [])
  switch (event.type) {
    case 'page.created':
    case 'page.updated':
    case 'page.content_changed':
    case 'properties.changed':
      return id(data['pageId']).map((pageId) => ({ pageId, structural: false }))
    case 'database.changed':
      return id(data['databaseId']).map((pageId) => ({ pageId, structural: false }))
    case 'page.moved':
      return [...id(data['pageId']), ...id(data['oldParentId'])].map((pageId) => ({ pageId, structural: true }))
    case 'page.deleted':
    case 'page.restored':
      // The parent stands for a page that has been deleted for good since. A start page can go with a page above it.
      return [
        ...id(data['pageId']),
        ...id(data['parentId']),
        ...(Array.isArray(data['pageIds']) ? data['pageIds'] : []).filter((pageId) => starts.has(pageId)),
      ].map((pageId) => ({ pageId, structural: true }))
    case 'space.changed':
      // Deleting a space tells about no page.
      return [...starts]
        .filter(([, spaceId]) => spaceId === data['spaceId'])
        .map(([pageId]) => ({ pageId, structural: true }))
    case 'access.changed':
      // Ids of spaces find no page and are skipped: grants of a space change who may read, not what is published.
      return (Array.isArray(data['targetIds']) ? data['targetIds'] : [])
        .flatMap(id)
        .map((pageId) => ({ pageId, structural: true }))
    default:
      return []
  }
}

/** A transaction handle for `jobs.enqueue` on the connection that moves the event cursor. */
function connectionOnly(db: Db): Tx {
  const refuse = (): never => {
    throw new Error('Only the connection of this transaction is available here')
  }
  return { db, actor, emit: refuse, emitMany: refuse, afterCommit: refuse, audit: refuse }
}

/** Raises `wanted` of every site a batch of events concerns and queues a combined run for each. */
async function handle(ctx: AppContext, publishing: Publishing, events: StoredEvent[], trx: Db): Promise<void> {
  const relevant = events.filter((event) => RELEVANT.has(event.type))
  if (relevant.length === 0) return
  const sites = await trx
    .selectFrom('publish_sites')
    .innerJoin('pages', 'pages.id', 'publish_sites.root_page_id')
    .select(['publish_sites.id', 'publish_sites.root_page_id', 'pages.space_id'])
    .where('publish_sites.enabled', '=', true)
    .execute()
  if (sites.length === 0) return
  const starts = new Map(sites.map((site) => [site.root_page_id, site.space_id]))
  const list = relevant.flatMap((event) => touches(event, starts))
  const lines = await lineages(
    trx,
    list.map((touch) => touch.pageId),
  )
  const concerned = new Set<string>()
  for (const touch of list) {
    const lineage = lines.get(touch.pageId)
    if (!lineage) continue
    for (const site of sites)
      if (touch.structural ? below(lineage, site.root_page_id) : publishedIn(lineage, site.root_page_id))
        concerned.add(site.id)
  }
  if (concerned.size === 0) return
  await trx
    .updateTable('publish_sites')
    .set({ wanted: NEXT_STATE })
    .where('id', 'in', [...concerned])
    .execute()
  const now = Date.now()
  for (const siteId of concerned) {
    const known = publishing.changes.get(siteId)
    publishing.changes.set(siteId, { first: known?.first ?? now, last: now })
    await ctx.jobs.enqueue(RUN_JOB, { siteId } satisfies RunJob, {
      tx: connectionOnly(trx),
      key: `site:${siteId}`,
      delaySeconds: ctx.config.PUBLISH_DELAY_SECONDS,
    })
  }
}

/** Handles all stored events that are ready. */
export function consume(ctx: AppContext, publishing: Publishing): Promise<number> {
  return consumeAll(ctx, CONSUMER, (events, trx) => handle(ctx, publishing, events, trx))
}

/**
 * Seconds to wait before a run should start: changes are combined until the site has been quiet for
 * `PUBLISH_DELAY_SECONDS`, but not longer than `PUBLISH_MAX_DELAY_SECONDS` after the first one. Zero: start now.
 */
export function waitBeforeRun(ctx: AppContext, publishing: Publishing, siteId: string, now = Date.now()): number {
  const changes = publishing.changes.get(siteId)
  if (!changes) return 0
  const quiet = ctx.config.PUBLISH_DELAY_SECONDS * 1000 - (now - changes.last)
  const cap = ctx.config.PUBLISH_MAX_DELAY_SECONDS * 1000 - (now - changes.first)
  const wait = Math.min(quiet, cap)
  return wait > 0 ? Math.ceil(wait / 1000) : 0
}

/** Failures that may pass by themselves, and those that leave something online that should not be. */
const worthAnotherTry = (error: string | null) =>
  error !== null && (error.startsWith(UNREACHABLE) || error.includes(STILL_ONLINE))

/**
 * Queues runs that should happen and have no job: after a restart, after a job was lost, or after an unreachable
 * target, with a growing pause between attempts. The same for files at earlier targets.
 */
export async function sweep(ctx: AppContext): Promise<void> {
  const sites = await ctx.db
    .selectFrom('publish_sites')
    .select(['id'])
    .where('enabled', '=', true)
    .where((eb) =>
      eb.or([
        eb('wanted', '>', eb.ref('published')),
        eb.exists(
          eb
            .selectFrom('publish_runs')
            .select('id')
            .whereRef('publish_runs.site_id', '=', 'publish_sites.id')
            .where('status', 'in', ['queued', 'running']),
        ),
      ]),
    )
    .execute()
  for (const site of sites) {
    const recent = await ctx.db
      .selectFrom('publish_runs')
      .select(['status', 'error', 'finished_at'])
      .where('site_id', '=', site.id)
      .orderBy('created_at', 'desc')
      .limit(10)
      .execute()
    const failures = recent.findIndex((run) => run.status !== 'failed')
    const failed = failures === -1 ? recent.length : failures
    const last = recent[0]
    if (last?.status === 'failed' && last.finished_at) {
      // Other failures wait for a change or a person.
      if (!worthAnotherTry(last.error)) continue
      if (Date.now() - last.finished_at.getTime() < pauseAfter(failed) * 1000) continue
    }
    await ctx.jobs.enqueue(RUN_JOB, { siteId: site.id } satisfies RunJob, { key: `site:${site.id}` })
  }
  for (const siteId of await sitesToCleanUp(ctx.db)) await enqueueCleanUp(ctx, siteId)
}

export const enqueueCleanUp = (ctx: AppContext, siteId: string) =>
  ctx.jobs.enqueue(RUN_JOB, { siteId, cleanUp: true } satisfies RunJob, { key: `site:${siteId}:clean-up` })
