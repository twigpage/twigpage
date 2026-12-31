import { stat } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import fastifyStatic from '@fastify/static'
import swagger from '@fastify/swagger'
import { ContentBlock, Filter, idInPageSegment } from '@twigpage/schema/api'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod'
import { z } from 'zod'
import type { AppContext } from '../core/context.ts'
import { sha256 } from '../core/ids.ts'
import { isInternalRequest } from '../core/internal.ts'
import type { Api, Routes } from '../core/routes.ts'
import { VERSION } from '../core/version.ts'
import { pendingMigrations } from '../db/index.ts'

/** Paths that belong to the server. Unknown addresses there are errors, never the web app. */
const SERVER_PATHS = /^\/(api|collab|mcp)(\/|$)/
const CHECK_TIMEOUT_MS = 3_000

/** Content Security Policy. No inline scripts; the editor and diagrams set inline styles, which cannot be avoided. */
export function contentSecurityPolicy(publicUrl: string): Record<string, string[] | null> {
  const url = new URL(publicUrl)
  const socket = `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`
  return {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'"],
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:', 'blob:'],
    mediaSrc: ["'self'", 'data:', 'blob:'],
    fontSrc: ["'self'", 'data:'],
    // Older browsers do not count WebSockets to the same host as 'self'.
    connectSrc: ["'self'", socket],
    workerSrc: ["'self'", 'blob:'],
    // The preview of PDF files. Every other file comes with a policy of its own that allows nothing (see files/routes.ts).
    objectSrc: ["'self'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
    upgradeInsecureRequests: url.protocol === 'https:' ? [] : null,
  }
}

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} did not answer within ${CHECK_TIMEOUT_MS} ms`)),
      CHECK_TIMEOUT_MS,
    )
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function readiness(ctx: AppContext): Promise<Record<string, 'ok' | 'failed'>> {
  const checks: Record<string, () => Promise<void>> = {
    database: async () => {
      const pending = await pendingMigrations(ctx.db)
      if (pending.length) throw new Error(`Migrations not applied: ${pending.join(', ')}`)
    },
    storage: () => ctx.storage.prepare(),
  }
  const results: Record<string, 'ok' | 'failed'> = {}
  await Promise.all(
    Object.entries(checks).map(async ([name, check]) => {
      try {
        await withTimeout(check(), name)
        results[name] = 'ok'
      } catch (error) {
        ctx.log.warn({ err: error, check: name }, 'Readiness check failed')
        results[name] = 'failed'
      }
    }),
  )
  return results
}

/** Files with a content hash in their name never change, so browsers may keep them; index.html must always be fresh. */
function cacheControl(path: string): string {
  if (path.startsWith('/assets/')) return 'public, max-age=31536000, immutable'
  if (path === '/index.html') return 'no-store'
  return 'no-cache'
}

/** `/p/<title>-<id>`, and `/<title>-<id>` as imported links have it. */
function isPageAddress(path: string): boolean {
  const segment = /^\/(?:p\/)?([^/]+)\/?$/.exec(path)?.[1]
  return Boolean(segment && idInPageSegment(segment))
}

async function serveWebApp(root: string, request: FastifyRequest, reply: FastifyReply) {
  let path: string
  try {
    path = decodeURIComponent(new URL(request.url, 'http://site.invalid').pathname)
  } catch {
    return reply.status(400).send({ error: { code: 'bad_request', message: 'The address is not valid.' } })
  }
  if (SERVER_PATHS.test(path)) return reply.status(404).send({ error: { code: 'not_found', message: 'Not found.' } })
  const file = resolve(root, `.${path}`)
  if (path !== '/' && (file === root || file.startsWith(root + sep))) {
    const info = await stat(file).catch(() => null)
    if (info?.isFile()) {
      const relative = file.slice(root.length).split(sep).join('/')
      return reply
        .header('cache-control', cacheControl(relative))
        .sendFile(relative.slice(1), root, { cacheControl: false })
    }
  }
  // An address with a file extension that does not exist is a missing file, not a page of the app. The address of a
  // page is never a file, also when the title in front of its id holds a dot ("release-2.4-<id>").
  if (extname(path) && !isPageAddress(path))
    return reply.status(404).send({ error: { code: 'not_found', message: 'Not found.' } })
  return reply.header('cache-control', 'no-store').sendFile('index.html', root, { cacheControl: false })
}

/**
 * Recursive types must be named components in the OpenAPI document: inline, their self-references would point
 * nowhere. Add new recursive types of the API here; the OpenAPI test finds any that are missing.
 */
const NAMED_SCHEMAS: [z.ZodType, string][] = [
  [ContentBlock, 'ContentBlock'],
  [Filter, 'Filter'],
]

/**
 * Everything outside `/api/v1`: security headers, rate limits and the OpenAPI document for all routes, health checks
 * and the web app. Runs before the modules add their routes, so that the plugins see every route.
 */
export async function root(http: Api, ctx: AppContext): Promise<void> {
  const { config } = ctx
  const https = config.PUBLIC_URL.startsWith('https:')
  await http.register(helmet, {
    contentSecurityPolicy: { useDefaults: false, directives: contentSecurityPolicy(config.PUBLIC_URL) },
    crossOriginEmbedderPolicy: false,
    strictTransportSecurity: https ? { maxAge: 31_536_000, includeSubDomains: false } : false,
  })
  await http.register(rateLimit, {
    global: true,
    max: config.TOKEN_RATE_LIMIT,
    timeWindow: 60_000,
    // Requests with a token are counted per token; the web app with its session cookie is not limited here.
    allowList: (request) => request.headers.authorization === undefined || isInternalRequest(request.headers),
    keyGenerator: (request) => `token:${sha256(request.headers.authorization ?? '')}`,
  })
  for (const [schema, id] of NAMED_SCHEMAS) if (!z.globalRegistry.has(schema)) z.globalRegistry.add(schema, { id })
  await http.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: `${config.INSTANCE_NAME} API`, version: VERSION },
      components: {
        securitySchemes: {
          token: { type: 'http', scheme: 'bearer', description: 'Personal or service account token (`twp_…`).' },
          session: { type: 'apiKey', in: 'cookie', name: 'twigpage_session' },
        },
      },
      security: [{ token: [] }, { session: [] }],
    },
    transform: jsonSchemaTransform,
    transformObject: jsonSchemaTransformObject,
  })

  http.get('/healthz', { schema: { hide: true } }, async (_request, reply) =>
    reply.header('cache-control', 'no-store').send({ ok: true }),
  )
  http.get('/readyz', { schema: { hide: true } }, async (_request, reply) => {
    const checks = await readiness(ctx)
    const ready = Object.values(checks).every((result) => result === 'ok')
    return reply
      .status(ready ? 200 : 503)
      .header('cache-control', 'no-store')
      .send({ ok: ready, checks })
  })

  if (config.WEB_ROOT) {
    const webRoot = resolve(config.WEB_ROOT)
    // Only for `reply.sendFile`. With `serve: false` the plugin never lists the folder itself, which is why the known
    // issues of its `glob` are listed as not concerning Twigpage (pnpm-workspace.yaml, osv-scanner.toml).
    await http.register(fastifyStatic, { root: webRoot, serve: false })
    http.get('/*', { schema: { hide: true } }, (request, reply) => serveWebApp(webRoot, request, reply))
  }
}

export const routes: Routes = (api) => {
  api.get('/openapi.json', { config: { public: true }, schema: { hide: true } }, async () => api.swagger())
}
