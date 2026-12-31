import cookie from '@fastify/cookie'
import fastify, { type FastifyError, LogController } from 'fastify'
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod'
import { type DestinationStream, type Logger, pino } from 'pino'
import { authenticateRequest, checkCsrf } from './auth/sessions.ts'
import { userDirectory } from './auth/users.ts'
import type { Config } from './config.ts'
import { clientAddress } from './core/address.ts'
import type { AppContext } from './core/context.ts'
import { MAX_JSON_DEPTH, tooDeep } from './core/depth.ts'
import { AppError } from './core/errors.ts'
import { EventBus } from './core/events.ts'
import { newId } from './core/ids.ts'
import type { Api } from './core/routes.ts'
import { SecretBox } from './core/secrets.ts'
import type { ObjectStorage } from './core/storage.ts'
import { type Telemetry, telemetryOff } from './core/telemetry.ts'
import { transactionRunner } from './core/transaction.ts'
import { VERSION } from './core/version.ts'
import { createDb, createPool } from './db/index.ts'
import { S3Storage } from './files/storage.ts'
import { PgBossJobs } from './jobs/index.ts'
import { createServices, registerModules, registerRoot, type Services } from './modules.ts'
import { createTelemetry } from './telemetry/index.ts'

/** SQLSTATE of text with a character that PostgreSQL cannot store (zero bytes), as text and inside JSON. */
const UNSTORABLE = new Set(['22021', '22P05'])
/** Longest path parameter after decoding: file names have up to 255 characters, ids of other systems 500. */
const MAX_PARAMETER = 1000

/** Time for requests to end by themselves when the server stops. */
const CLOSE_MS = 3000

const READING = new Set(['GET', 'HEAD', 'OPTIONS'])

export interface RouteInfo {
  method: string
  url: string
  /** Works without sign-in. */
  public: boolean
}

export interface App {
  ctx: AppContext
  http: Api
  /** Every registered route, for tests that check all of them. */
  routes: RouteInfo[]
  /** Starts jobs and the HTTP server. */
  start(): Promise<string>
  stop(): Promise<void>
}

export interface AppOverrides {
  storage?: ObjectStorage
  log?: Logger
  /** Receives the log lines instead of standard output. */
  logTo?: DestinationStream
  /** Replaces shared services, for tests of a single module. */
  services?: Partial<Services>
}

/** Builds the application. The database must be migrated already. */
export async function createApp(config: Config, overrides: AppOverrides = {}): Promise<App> {
  let telemetry: Telemetry = telemetryOff
  const logOptions = {
    level: config.LOG_LEVEL,
    redact: ['req.headers.authorization', 'req.headers.cookie'],
    ...(config.OTEL_EXPORTER_OTLP_ENDPOINT ? { mixin: () => telemetry.logFields() } : {}),
  }
  const log = overrides.log ?? (overrides.logTo ? pino(logOptions, overrides.logTo) : pino(logOptions))
  telemetry = await createTelemetry(config, log, VERSION)
  const pool = createPool(config.DATABASE_URL, config.DATABASE_POOL_SIZE)
  const db = createDb(pool, telemetry.query)
  const bus = new EventBus(log)
  const stopping = new AbortController()
  const ctx = {
    config,
    log,
    pool,
    db,
    bus,
    secrets: new SecretBox(config.MASTER_KEY),
    storage: overrides.storage ?? new S3Storage(config),
    transaction: transactionRunner(db, bus, log, newId, config.DATABASE_POOL_SIZE),
    jobs: new PgBossJobs(pool, log, telemetry),
    users: userDirectory(db),
    stopping: stopping.signal,
    telemetry,
  } as unknown as AppContext
  telemetry.gauge('db.used', () => pool.totalCount - pool.idleCount)
  telemetry.gauge('db.idle', () => pool.idleCount)
  telemetry.gauge('db.waiting', () => pool.waitingCount)
  // Services may use each other, so they get the context object before it is complete and must not call it at once.
  Object.assign(ctx, createServices(ctx), overrides.services)

  const http = fastify({
    loggerInstance: log,
    trustProxy: (_address, hop) => hop < config.TRUST_PROXY,
    bodyLimit: 12 * 1024 * 1024,
    routerOptions: { maxParamLength: MAX_PARAMETER },
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => newId(),
  }) as unknown as Api
  telemetry.attach(http)
  const routes: RouteInfo[] = []
  http.addHook('onRoute', (route) => {
    for (const method of [route.method].flat())
      routes.push({ method, url: route.url, public: route.config?.public === true })
  })
  http.setValidatorCompiler(validatorCompiler)
  http.setSerializerCompiler(serializerCompiler)
  await http.register(cookie)
  http.decorateRequest('actor', null as never)
  http.decorateRequest('csrfToken', null)

  http.addHook('onResponse', async (request, reply) => {
    request.log.debug(
      {
        method: request.method,
        route: request.routeOptions.url,
        status: reply.statusCode,
        ms: Math.round(reply.elapsedTime),
      },
      'Request',
    )
  })
  http.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof AppError) {
      return reply
        .status(error.status)
        .send({ error: { code: error.code, message: error.message, details: error.details } })
    }
    if (hasZodFastifySchemaValidationErrors(error)) {
      const details = error.validation.map((issue) => ({ path: issue.instancePath, message: issue.message }))
      return reply.status(400).send({ error: { code: 'bad_request', message: 'The request is not valid.', details } })
    }
    if (!isResponseSerializationError(error) && error.statusCode && error.statusCode < 500) {
      const code =
        error.statusCode === 413
          ? 'too_large'
          : error.statusCode === 429
            ? 'rate_limited'
            : error.statusCode === 415
              ? 'unsupported_type'
              : 'bad_request'
      return reply.status(error.statusCode).send({ error: { code, message: error.message } })
    }
    if (UNSTORABLE.has(error.code)) {
      const message = 'The text contains a character that cannot be stored.'
      return reply.status(400).send({ error: { code: 'bad_request', message } })
    }
    request.log.error({ err: error, method: request.method, route: request.routeOptions.url }, 'Request failed')
    return reply.status(500).send({ error: { code: 'internal', message: 'Something went wrong.' } })
  })
  http.setNotFoundHandler((_request, reply) =>
    reply.status(404).send({ error: { code: 'not_found', message: 'Not found.' } }),
  )

  // On the root, so that it covers every route with a JSON body, the MCP endpoint included.
  http.addHook('preValidation', async (request) => {
    if (tooDeep(request.body))
      throw new AppError('bad_request', `The request is nested more than ${MAX_JSON_DEPTH} levels deep.`)
  })
  await registerRoot(http, ctx)
  await http.register(
    async (scope) => {
      const api = scope as unknown as Api
      api.addHook('onRequest', async (request) => {
        const auth = await authenticateRequest(ctx, request)
        if (auth) {
          checkCsrf(ctx, request, auth)
          // Checked here once for every route, so that a new route cannot forget it.
          if (auth.actor.scope === 'read' && !READING.has(request.method) && !request.routeOptions.config.readOnly)
            throw new AppError('forbidden', 'This access token may only read.')
          // The actor was loaded for this request alone, so it can carry where the request came from.
          auth.actor.ip = clientAddress(request.ip)
          request.actor = auth.actor
          request.csrfToken = auth.csrfToken
        } else if (!request.routeOptions.config.public) {
          throw new AppError('unauthenticated', 'Please sign in.')
        }
      })
      // Answers of the API are personal. Routes that may be kept (files) set their own header.
      api.addHook('onSend', async (_request, reply) => {
        if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store')
      })
      await registerModules(api, ctx)
    },
    { prefix: '/api/v1' },
  )

  return {
    ctx,
    http,
    routes,
    async start() {
      await ctx.storage.prepare()
      await ctx.jobs.start()
      return http.listen({ host: config.HOST, port: config.PORT })
    },
    async stop() {
      stopping.abort()
      // A download on a slow line ends much later than the time a container gets to stop, and what people wrote last
      // is only saved after it.
      const impatient = setTimeout(() => http.server.closeAllConnections(), CLOSE_MS)
      await http.close().finally(() => clearTimeout(impatient))
      await ctx.docs.flush()
      await bus.idle()
      await ctx.jobs.stop()
      await db.destroy()
      await telemetry.stop()
    },
  }
}
