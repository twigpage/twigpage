import type { Routes } from '../core/routes.ts'
import { databaseRoutes } from './routes.ts'

export { createDatabaseService } from './service.ts'

export const routes: Routes = (api, ctx) => {
  databaseRoutes(api, ctx)
}
