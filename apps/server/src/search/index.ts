import { type RelatedPage, SearchQuery, SearchResult, TitleHit, TitleSearchQuery } from '@twigpage/schema/api'
import { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { together } from '../core/lists.ts'
import type { Routes } from '../core/routes.ts'
import type { SearchService } from '../core/services.ts'
import type { Db } from '../db/index.ts'
import { requirePage } from '../permissions/index.ts'
import { applyLanguage, LANGUAGE_JOB, type LanguageJob, rebuildLanguage } from './language.ts'
import { ancestorsOf, type SearchOptions, searchPages } from './query.ts'
import { searchTitles, type TitleRow } from './titles.ts'
import { addWords, rebuildWords } from './words.ts'

export { applyLanguage, LANGUAGE_JOB, type LanguageJob, rebuildLanguage } from './language.ts'
export { searchPages } from './query.ts'
export { addWords, rebuildWords } from './words.ts'

export const createSearchService = (ctx: AppContext): SearchService => ({
  rebuildLanguage: (tx, of) => rebuildLanguage(ctx, tx, of),
})

async function breadcrumbs(db: Db, actor: Actor, pageIds: readonly string[]): Promise<Map<string, RelatedPage[]>> {
  const result = new Map<string, RelatedPage[]>()
  for (const id of pageIds) result.set(id, await ancestorsOf(db, actor, id))
  return result
}

const toHit = (row: TitleRow, crumbs: RelatedPage[]): TitleHit => ({
  id: row.id,
  title: row.title,
  icon: row.icon,
  spaceId: row.space_id,
  kind: row.kind,
  databaseId: row.database_id,
  breadcrumbs: crumbs,
})

export const REBUILD_WORDS_JOB = 'search.rebuild-words'

export const routes: Routes = (api, ctx) => {
  // The word list follows content changes at once; the daily rebuild catches anything missed and drops old words.
  const addWordsOf = together((pageIds: string[]) => addWords(ctx.db, pageIds))
  ctx.bus.on(['page.created', 'page.content_changed'], (event) => addWordsOf(event.data.pageId))
  ctx.bus.on('page.updated', async (event) => {
    if (event.data.fields.includes('title')) await addWordsOf(event.data.pageId)
  })
  ctx.jobs.define(REBUILD_WORDS_JOB, () => rebuildWords(ctx.db), { schedule: '41 2 * * *', concurrency: 1 })
  ctx.jobs.define<LanguageJob>(LANGUAGE_JOB, async (job, signal) => {
    await applyLanguage(ctx.db, job, signal)
  })

  api.get('/search', { schema: { querystring: SearchQuery, response: { 200: SearchResult } } }, async (request) => {
    const { actor } = request
    const query: SearchOptions = request.query
    if (query.under) await requirePage(ctx.db, actor, query.under, 'view')
    const { hits, total } = await searchPages(ctx.db, actor, query)
    const crumbs = await breadcrumbs(
      ctx.db,
      actor,
      hits.map((hit) => hit.id),
    )
    return {
      total,
      hits: hits.map((hit) => ({
        page: {
          id: hit.id,
          title: hit.title,
          icon: hit.icon,
          spaceId: hit.space_id,
          kind: hit.kind,
          databaseId: hit.database_id,
        },
        breadcrumbs: crumbs.get(hit.id) ?? [],
        snippet: hit.snippet,
        match: hit.match,
        ...(hit.missing ? { missing: hit.missing } : {}),
        updatedAt: hit.updated_at.toISOString(),
      })),
    }
  })

  api.get(
    '/search/titles',
    { schema: { querystring: TitleSearchQuery, response: { 200: z.array(TitleHit) } } },
    async (request) => {
      const { actor } = request
      const rows = await searchTitles(ctx.db, actor, request.query.q, request.query.limit)
      const crumbs = await breadcrumbs(
        ctx.db,
        actor,
        rows.map((row) => row.id),
      )
      return rows.map((row) => toHit(row, crumbs.get(row.id) ?? []))
    },
  )
}
