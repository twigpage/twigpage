import type { Routes } from '../core/routes.ts'
import { databaseRoutes } from './routes.ts'

/** For imports, which create and update properties like a person changing the schema. */
export { lockSchemas } from './locks.ts'
export { createProperty, deleteProperty, updateProperty } from './properties.ts'
export { createDatabaseService } from './service.ts'

export const routes: Routes = (api, ctx) => {
  databaseRoutes(api, ctx)
}
