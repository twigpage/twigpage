import type { PagePublishing } from '@twigpage/schema/api'
import { sql } from 'kysely'
import type { Db } from '../db/index.ts'
import { toRun } from './sites.ts'

interface Step {
  id: string
  deleted: boolean
  template: boolean
  access_root: string
}

/** Why a page below the start page of a site is not on it, or null when it is. */
function reasonFor(lineage: Step[], rootIndex: number): string | null {
  const path = lineage.slice(0, rootIndex + 1)
  const reference = lineage[rootIndex]!.access_root
  if (path.some((step) => step.deleted)) return 'The page is in the trash.'
  if (path.some((step) => step.template)) return 'Templates are not published.'
  if (path.some((step) => step.access_root !== reference))
    return 'The page has its own permissions, or lies below a page that has them. Such pages are not published.'
  return null
}

/**
 * The sites a page belongs to by its place in the tree, with its public address or the reason why it is not
 * published. The caller has checked that the person may see the page.
 */
export async function pagePublishing(db: Db, pageId: string): Promise<PagePublishing & { siteIds: string[] }> {
  const { rows: lineage } = await sql<Step>`
    with recursive up as (
      select p.id, p.parent_id, p.deleted_at is not null as deleted, p.is_template as template, p.access_root, 0 as depth
      from pages p where p.id = ${pageId}::uuid
      union all
      select p.id, p.parent_id, p.deleted_at is not null, p.is_template, p.access_root, up.depth + 1
      from pages p join up on p.id = up.parent_id where up.depth < 1000
    ) select id, deleted, template, access_root from up order by depth`.execute(db)
  const ids = lineage.map((step) => step.id)
  if (ids.length === 0) return { sites: [], siteIds: [] }
  const sites = await db
    .selectFrom('publish_sites')
    .select(['id', 'name', 'root_page_id', 'enabled', 'published'])
    .where('root_page_id', 'in', ids)
    .orderBy('name')
    .execute()
  const result: PagePublishing['sites'] = []
  const siteIds: string[] = []
  for (const site of sites) {
    const rootIndex = ids.indexOf(site.root_page_id)
    const lastRun = await db
      .selectFrom('publish_runs')
      .selectAll()
      .where('site_id', '=', site.id)
      .where('status', '<>', 'queued')
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst()
    let reason = reasonFor(lineage, rootIndex)
    let url: string | null = null
    if (!reason) {
      siteIds.push(site.id)
      const path = await db
        .selectFrom('publish_paths')
        .select('url')
        .where('site_id', '=', site.id)
        .where('page_id', '=', pageId)
        .where('current', '=', true)
        .executeTakeFirst()
      url = path?.url ?? null
      if (!site.enabled) reason = 'The site is disabled.'
      else if (!url)
        reason = site.published === 0 ? 'The site has not been published yet.' : 'The page is not published yet.'
    }
    result.push({ siteId: site.id, siteName: site.name, url, reason, lastRun: lastRun ? toRun(lastRun) : null })
  }
  return { sites: result, siteIds }
}
