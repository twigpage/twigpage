import * as admin from './admin/index.ts'
import * as auth from './auth/index.ts'
import * as comments from './comments/index.ts'
import type { AppContext } from './core/context.ts'
import type { Api } from './core/routes.ts'
import * as databases from './databases/index.ts'
import * as docs from './docs/index.ts'
import * as files from './files/index.ts'
import * as imports from './imports/index.ts'
import * as liveEvents from './live-events/index.ts'
import * as mail from './mail/index.ts'
import * as mcp from './mcp/index.ts'
import * as notifications from './notifications/index.ts'
import * as pages from './pages/index.ts'
import * as publishing from './publishing/index.ts'
import * as search from './search/index.ts'
import * as web from './web/index.ts'
import * as webhooks from './webhooks/index.ts'

export type Services = Pick<
  AppContext,
  'docs' | 'files' | 'mail' | 'notifications' | 'databases' | 'pages' | 'search' | 'auth'
>

/** Creates the services modules share. A service may keep `ctx`, but must not use other services while it is created. */
export function createServices(ctx: AppContext): Services {
  return {
    docs: docs.createDocService(ctx),
    files: files.createFileService(ctx),
    mail: mail.createMailService(ctx),
    notifications: notifications.createNotificationService(ctx),
    databases: databases.createDatabaseService(ctx),
    pages: pages.createPageService(ctx),
    search: search.createSearchService(ctx),
    auth: auth.createAuthService(ctx),
  }
}

/** Every module adds its routes, jobs and event listeners in its `routes` function. */
const MODULES = [
  auth,
  admin,
  pages,
  docs,
  files,
  comments,
  notifications,
  mail,
  search,
  databases,
  liveEvents,
  webhooks,
  mcp,
  publishing,
  imports,
  web,
]

export async function registerModules(api: Api, ctx: AppContext): Promise<void> {
  for (const module of MODULES) await module.routes(api, ctx)
}

/** Plugins and routes outside `/api/v1` (security headers, rate limits, OpenAPI, health, web app). Runs first. */
export async function registerRoot(http: Api, ctx: AppContext): Promise<void> {
  await web.root(http, ctx)
  await mcp.root(http, ctx)
}
