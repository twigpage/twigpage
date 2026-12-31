import type { Routes } from '../core/routes.ts'
import { deletedSpaceRoutes } from './deleted-spaces.ts'
import { grantRoutes } from './grants.ts'
import { personalRoutes } from './personal.ts'
import { pageRoutes } from './routes.ts'
import { spaceRoutes } from './spaces.ts'
import { verificationRoutes } from './verification.ts'

export { createPageService } from './service.ts'

export const routes: Routes = async (api, ctx) => {
  await spaceRoutes(api, ctx)
  await deletedSpaceRoutes(api, ctx)
  await pageRoutes(api, ctx)
  await grantRoutes(api, ctx)
  await personalRoutes(api, ctx)
  await verificationRoutes(api, ctx)
}
