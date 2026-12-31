import { randomBytes } from 'node:crypto'
import type { CreateToken, Grant, Role } from '@twigpage/schema/api'
import pg from 'pg'
import { pino } from 'pino'
import type { z } from 'zod'
import { type App, type AppOverrides, createApp } from '../src/app.ts'
import { actorForUser, createSession, TOKEN_PREFIX } from '../src/auth/sessions.ts'
import { type Config, loadConfig } from '../src/config.ts'
import type { Actor } from '../src/core/actor.ts'
import { newId, randomToken, sha256 } from '../src/core/ids.ts'
import { SESSION_COOKIE } from '../src/core/sessions.ts'
import { createPool, migrate } from '../src/db/index.ts'
import { MemoryStorage } from '../src/files/storage.ts'

/**
 * Starts the real application on its own, empty database. Needs the services of `deploy/dev.compose.yaml`; another
 * host is set with `TWIGPAGE_DEV_HOST`.
 */
export const DEV_HOST = process.env.TWIGPAGE_DEV_HOST ?? '127.0.0.1'
const ADMIN_URL = `postgres://twigpage:twigpage-dev@${DEV_HOST}:5440/twigpage`
const TEMPLATE = `template_${process.env.TWIGPAGE_TEST_RUN ?? 'manual'}`

export interface Reply<T = any> {
  status: number
  body: T
}

export interface TestUser {
  id: string
  name: string
  actor: Actor
  /** Request with the session cookie and CSRF token, like the web app. `path` is relative to `/api/v1`. */
  request<T = any>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<Reply<T>>
  /** Like `request`, but fails the test unless the answer is a success, and returns only the body. */
  ok<T = any>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T>
  /** The session cookie, for WebSocket connections. */
  cookie: string
  csrfToken: string
  /** Creates an access token directly in the database. */
  token(scope?: z.infer<typeof CreateToken>['scope']): Promise<string>
}

export interface TestApp extends App {
  config: Config
  /** Address of the running server; only with `listen: true`. */
  url: string
  user(name: string, options?: { admin?: boolean; groups?: string[] }): Promise<TestUser>
  /** A new session of a user who exists in the database already. */
  signIn(userId: string): Promise<TestUser>
  group(name: string): Promise<string>
  /** Creates a space directly in the database. */
  space(grants: Grant[] | Record<string, Role>, name?: string): Promise<string>
  /** Waits for event listeners, then runs all jobs that are due. */
  settle(): Promise<void>
  /** Starts another application on the same database, for tests of crashes and restarts. */
  restart(): Promise<TestApp>
  close(): Promise<void>
}

export interface TestOptions {
  /** Listen on a free port, for WebSocket, browsers and MCP clients. */
  listen?: boolean
  config?: Partial<Record<keyof Config, string>>
  storage?: 'memory' | 's3'
  /** Replaces shared services, for tests of a single module. */
  services?: AppOverrides['services']
  /** Receives the log lines, written by the application's own logger. */
  logTo?: AppOverrides['logTo']
  /** A migrated database from `createDatabase` to run on instead of a copy of the template. Dropped on close. */
  database?: string
}

async function admin<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: ADMIN_URL })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

/** Called once per test run, see `global-setup.ts`. */
export async function createTemplate(): Promise<void> {
  await admin((client) => client.query(`create database ${TEMPLATE}`))
  const pool = createPool(ADMIN_URL.replace(/twigpage$/, TEMPLATE), 1)
  await migrate(pool)
  await pool.end()
}
export const dropTemplate = () => admin((client) => client.query(`drop database if exists ${TEMPLATE} with (force)`))

export const databaseUrl = (name: string): string => ADMIN_URL.replace(/twigpage$/, name)

/** A database of its own: empty, for tests of migrations, or a copy of the migrated template. */
export async function createDatabase({ template = false } = {}): Promise<string> {
  const name = `test_${newId().replaceAll('-', '')}`
  await admin((client) => client.query(`create database ${name}${template ? ` template ${TEMPLATE}` : ''}`))
  return name
}
export const dropDatabase = (name: string) =>
  admin((client) => client.query(`drop database if exists ${name} with (force)`))

export async function createTestApp(options: TestOptions = {}): Promise<TestApp> {
  const database = options.database ?? (await createDatabase({ template: true }))
  const storage = options.storage === 's3' ? undefined : new MemoryStorage()
  const config = loadConfig({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    PUBLIC_URL: 'http://localhost:3000',
    LOG_LEVEL: 'warn',
    DATABASE_URL: databaseUrl(database),
    DATABASE_POOL_SIZE: '10',
    MASTER_KEY: randomBytes(32).toString('base64'),
    OIDC_ISSUER: 'http://localhost:9/none',
    OIDC_CLIENT_ID: 'test',
    OIDC_ALLOW_HTTP: 'true',
    S3_ENDPOINT: `http://${DEV_HOST}:5441`,
    S3_BUCKET: database.replaceAll('_', '-'),
    S3_ACCESS_KEY: 'twigpage-dev',
    S3_SECRET_KEY: 'twigpage-dev-secret',
    SAVE_DEBOUNCE_MS: '50',
    SAVE_MAX_DEBOUNCE_MS: '200',
    ...options.config,
  })
  const open = new Set<App>()
  const build = async (): Promise<TestApp> => {
    // Expected refusals are no news in tests; unexpected errors are.
    const app = await createApp(config, {
      ...(storage ? { storage } : {}),
      ...(options.services ? { services: options.services } : {}),
      ...(options.logTo ? { logTo: options.logTo } : { log: pino({ level: config.LOG_LEVEL }) }),
    })
    open.add(app)
    let url = ''
    if (options.listen) url = await app.http.listen({ host: '127.0.0.1', port: 0 })
    else await app.http.ready()
    if (!storage) await app.ctx.storage.prepare()

    const test: TestApp = {
      ...app,
      config,
      url,
      async user(name, { admin: isAdmin = false, groups = [] } = {}) {
        const id = newId()
        const { db } = app.ctx
        const email = `${name.toLowerCase().replaceAll(/\W+/g, '.')}@example.com`
        await db
          .insertInto('users')
          .values({ id, issuer: config.OIDC_ISSUER, subject: id, name, email, is_admin: isAdmin })
          .execute()
        for (const group_id of groups)
          await db.insertInto('group_members').values({ group_id, user_id: id, source: 'manual' }).execute()
        return test.signIn(id)
      },
      async signIn(id) {
        const { db } = app.ctx
        const session = await createSession(app.ctx, id, 'test')
        const actor = (await actorForUser(db, id))!
        const cookie = `${SESSION_COOKIE}=${session.token}`
        const user: TestUser = {
          id,
          name: actor.name,
          actor: { ...actor, sessionId: session.id },
          cookie,
          csrfToken: session.csrfToken,
          async request(method, path, body) {
            const response = await app.http.inject({
              method,
              url: `/api/v1${path}`,
              headers: {
                cookie,
                'x-csrf-token': session.csrfToken,
                ...(body === undefined ? {} : { 'content-type': 'application/json' }),
              },
              ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
            })
            const json = response.headers['content-type']?.toString().includes('json')
            return { status: response.statusCode, body: (json ? response.json() : response.body) as never }
          },
          async ok(method, path, body) {
            const reply = await user.request(method, path, body)
            if (reply.status >= 300) throw new Error(`${method} ${path}: ${reply.status} ${JSON.stringify(reply.body)}`)
            return reply.body
          },
          async token(scope = 'write') {
            const token = TOKEN_PREFIX + randomToken()
            await db
              .insertInto('api_tokens')
              .values({
                id: newId(),
                user_id: id,
                name: 'test',
                token_hash: sha256(token),
                prefix: token.slice(0, 8),
                scope,
                created_by: id,
                expires_at: new Date(Date.now() + 3_600_000),
              })
              .execute()
            return token
          },
        }
        return user
      },
      async group(name) {
        const id = newId()
        await app.ctx.db.insertInto('groups').values({ id, name }).execute()
        return id
      },
      async space(grants, name = 'Space') {
        const id = newId()
        const list: Grant[] = Array.isArray(grants)
          ? grants
          : Object.entries(grants).map(([user, role]) => ({ subject: { kind: 'user', id: user }, role }))
        await app.ctx.db
          .insertInto('spaces')
          .values({ id, name, position: `a${id}` })
          .execute()
        await app.ctx.db
          .insertInto('grants')
          .values(
            list.map((g) => ({
              target_id: id,
              subject_kind: g.subject.kind,
              subject_id: g.subject.kind === 'everyone' ? null : g.subject.id,
              role: g.role,
            })),
          )
          .execute()
        return id
      },
      async settle() {
        await app.ctx.bus.idle()
        await app.ctx.jobs.drain()
        await app.ctx.bus.idle()
      },
      restart: build,
      async close() {
        for (const one of open) await one.stop().catch(() => {})
        open.clear()
        await dropDatabase(database)
      },
    }
    return test
  }
  return build()
}
