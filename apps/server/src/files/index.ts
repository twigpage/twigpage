import type { AppContext } from '../core/context.ts'
import { together } from '../core/lists.ts'
import type { Routes } from '../core/routes.ts'
import type { FileService } from '../core/services.ts'
import { adoptFiles, cleanUpFiles, clearMarksForPage, clearMarksForProperties, removeStrayObjects } from './cleanup.ts'
import { fileRoutes } from './routes.ts'
import { ADOPT_JOB, createFileService as build } from './service.ts'

export { cleanUpFiles, removeStrayObjects } from './cleanup.ts'

const services = new WeakMap<AppContext, ReturnType<typeof build>>()

export function createFileService(ctx: AppContext): FileService {
  const service = build(ctx)
  services.set(ctx, service)
  return service
}

export const CLEANUP_JOB = 'files.cleanup'
export const STRAYS_JOB = 'files.strays'

export const routes: Routes = async (api, ctx) => {
  // Tests may replace the service; the routes then still serve the real one.
  const files = services.get(ctx) ?? build(ctx)
  await fileRoutes(api, ctx, files)

  ctx.jobs.define(
    CLEANUP_JOB,
    async () => {
      const result = await cleanUpFiles(ctx)
      ctx.log.info(result, 'File clean-up done')
    },
    { schedule: '41 3 * * *', timeoutSeconds: 6 * 3600, retryLimit: 2 },
  )

  ctx.jobs.define(
    ADOPT_JOB,
    async () => {
      const adopted = await adoptFiles(ctx)
      if (adopted > 0) ctx.log.info({ adopted }, 'Files of deleted pages went to other pages that use them')
    },
    { timeoutSeconds: 3600 },
  )
  // Once a week: such objects are rare, and only a large storage takes long to list.
  ctx.jobs.define(
    STRAYS_JOB,
    async () => {
      const removed = await removeStrayObjects(ctx)
      if (removed > 0) ctx.log.warn({ removed }, 'Removed objects from the storage that no file knew about')
    },
    { schedule: '11 5 * * 0', timeoutSeconds: 3600 },
  )

  // A page that uses a marked file again clears the mark at once instead of at the next daily run.
  ctx.bus.on(['page.content_changed', 'page.updated', 'page.restored'], async (event) => {
    await clearMarksForPage(ctx, event.data.pageId)
  })
  const clearForProperties = together((pageIds: string[]) => clearMarksForProperties(ctx, pageIds))
  ctx.bus.on('properties.changed', (event) => clearForProperties(event.data.pageId))
}
