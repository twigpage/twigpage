import type { Routes } from '../core/routes.ts'
import { deletedSpaceRoutes } from './deleted-spaces.ts'
import { grantRoutes } from './grants.ts'
import { personalRoutes } from './personal.ts'
import { pageRoutes } from './routes.ts'
import { spaceRoutes } from './spaces.ts'
import { verificationRoutes } from './verification.ts'

/** For other modules: databases create their page with `createPage(tx, ctx, { ..., kind: 'database' })`. */
export { setPositions } from './positions.ts'
export { createPage, createRows, type NewPage, trashPage, updatePage } from './service.ts'

export const routes: Routes = async (api, ctx) => {
  await spaceRoutes(api, ctx)
  await deletedSpaceRoutes(api, ctx)
  await pageRoutes(api, ctx)
  await grantRoutes(api, ctx)
  await personalRoutes(api, ctx)
  await verificationRoutes(api, ctx)
}
