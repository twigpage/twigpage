import { readFileSync } from 'node:fs'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { Locale } from '@twigpage/schema/api'
import { z } from 'zod'

/**
 * All settings come from environment variables. For every variable `NAME` a file can be given instead with `NAME_FILE`,
 * which is the right way for secrets.
 */
const flag = z.enum(['true', 'false']).transform((v) => v === 'true')
const list = z.string().transform((v) =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
)

/** `name=value` pairs with percent-encoded values, as OpenTelemetry writes them. Values are secrets: never in messages. */
const headers = z.string().transform((text, issue) => {
  const result: Record<string, string> = {}
  for (const pair of text.split(',').filter((part) => part.trim())) {
    const split = pair.indexOf('=')
    const name = pair.slice(0, Math.max(0, split)).trim()
    try {
      const value = decodeURIComponent(pair.slice(split + 1).trim())
      validateHeaderName(name)
      validateHeaderValue(name, value)
      result[name] = value
    } catch {
      issue.addIssue({
        code: 'custom',
        message: 'must be name=value pairs, separated by commas, values percent-encoded',
      })
      return z.NEVER
    }
  }
  return result
})

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().default(3000),
  /** Address people use in the browser, without trailing slash. */
  PUBLIC_URL: z.url().transform((v) => v.replace(/\/+$/, '')),
  /** Number of reverse proxies in front, or false. Needed for correct client addresses. */
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Folder with the built web app. Empty: the web app is served elsewhere (development). */
  WEB_ROOT: z.string().default(''),

  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_SIZE: z.coerce.number().int().min(8).default(20),

  /** 32 random bytes as base64. Encrypts secrets entered in the app. */
  MASTER_KEY: z.string().refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes in base64'),

  INSTANCE_NAME: z.string().default('Twigpage'),
  INSTANCE_LOGO_URL: z.string().default(''),
  INSTANCE_ACCENT_COLOR: z.string().default(''),
  DEFAULT_LOCALE: Locale.default('en'),
  /** Shown to everybody who uses the app. A changed version must point to its own source code. */
  SOURCE_URL: z.url().default('https://github.com/twigpage/twigpage'),

  OIDC_ISSUER: z.url(),
  OIDC_CLIENT_ID: z.string().min(1),
  OIDC_CLIENT_SECRET: z.string().default(''),
  OIDC_SCOPES: z.string().default('openid profile email'),
  OIDC_LABEL: z.string().default('Sign in'),
  OIDC_CLAIM_NAME: z.string().default('name'),
  OIDC_CLAIM_EMAIL: z.string().default('email'),
  OIDC_CLAIM_GROUPS: z.string().default('groups'),
  /** For providers that check addresses but send no `email_verified` claim. */
  OIDC_TRUST_EMAIL: flag.default(false),
  /** Only for local test providers without HTTPS. */
  OIDC_ALLOW_HTTP: flag.default(false),
  /** People who become administrators at sign-in: subjects or email addresses the provider has verified. */
  ADMIN_USERS: list.default([]),
  /** Members of these groups (claim values) become administrators. */
  ADMIN_GROUPS: list.default([]),
  SESSION_DAYS: z.coerce.number().int().min(1).default(30),
  SESSION_IDLE_DAYS: z.coerce.number().int().min(1).default(7),

  S3_ENDPOINT: z.url(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().default('twigpage'),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: flag.default(true),
  MAX_UPLOAD_MB: z.coerce.number().int().min(1).default(200),
  MAX_DOCUMENT_MB: z.coerce.number().int().min(1).default(20),
  /** Deleted files stay in storage this long, so that a restored older database still finds them. */
  FILE_RETENTION_DAYS: z.coerce.number().int().min(1).default(60),

  /** Empty: no email is sent. */
  SMTP_URL: z.string().default(''),
  MAIL_FROM: z.string().default(''),
  /** Notifications wait this long before they are emailed, so that people who read them in the app get no email. */
  MAIL_DELAY_SECONDS: z.coerce.number().int().min(0).default(180),

  /** Hosts or CIDR ranges in private networks that webhooks and imports may reach. */
  OUTBOUND_ALLOW: list.default([]),
  /** `source=address` pairs that replace the API address of an importer, for tests and proxies. */
  IMPORT_API_URLS: list.default([]),
  // 0 keeps each source's own limit; a higher number is for load tests against a fake source or a proxy.
  IMPORT_REQUESTS_PER_SECOND: z.coerce.number().min(0).default(0),
  /** Folder for publishing targets of kind `folder`. Empty: not available. */
  PUBLISH_FOLDER: z.string().default(''),
  /** A site is published this long after the last change, so that changes made together go out together… */
  PUBLISH_DELAY_SECONDS: z.coerce.number().min(0).default(5),
  /** …but during constant editing at the latest this long after the first change. */
  PUBLISH_MAX_DELAY_SECONDS: z.coerce.number().min(0).default(60),
  /** First wait before an upload is tried again after a network error; it triples with each attempt. */
  PUBLISH_RETRY_SECONDS: z.coerce.number().min(0).default(10),
  /** Copies of published files by checksum, so that a run does not load every file again. Empty: a temporary folder. */
  PUBLISH_CACHE_FOLDER: z.string().default(''),
  /** Chromium that draws diagrams of published pages. Empty: the usual system paths. Without one, diagrams show as code. */
  CHROMIUM_PATH: z.string().default(''),
  /** Requests per minute for one token. */
  TOKEN_RATE_LIMIT: z.coerce.number().int().min(1).default(600),

  /**
   * Live documents are saved this long after the last change, and at the latest after the second value. Short, because
   * the browser says "Saved" only once a change is in the database.
   */
  SAVE_DEBOUNCE_MS: z.coerce.number().int().min(0).default(1000),
  SAVE_MAX_DEBOUNCE_MS: z.coerce.number().int().min(0).default(4000),
  /** An automatic version is kept after this pause in editing, and at this interval while editing goes on. */
  VERSION_IDLE_MINUTES: z.coerce.number().min(0).default(10),
  VERSION_INTERVAL_MINUTES: z.coerce.number().min(0).default(60),

  /** Address of an OpenTelemetry collector (OTLP over HTTP). Empty: no traces and metrics. */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]).default(''),
  /** Sent with every request to the collector, for example to sign in there. */
  OTEL_EXPORTER_OTLP_HEADERS: headers.default({}),
  OTEL_EXPORTER_OTLP_TIMEOUT: z.coerce.number().int().min(1).default(10_000),
  OTEL_SERVICE_NAME: z.string().min(1).default('twigpage'),
  /** Share of the traces that is sent, from 0 to 1. Metrics always count everything. */
  OTEL_TRACES_SAMPLER_ARG: z.coerce.number().min(0).max(1).default(1),
  OTEL_METRIC_EXPORT_INTERVAL: z.coerce.number().int().min(1).default(60_000),
})

export type Config = z.output<typeof Env>

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const values: Record<string, string> = {}
  for (const key of Object.keys(Env.shape)) {
    const file = env[`${key}_FILE`]
    const value = env[key] ?? (file ? readFileSync(file, 'utf8').trim() : undefined)
    if (value !== undefined) values[key] = value
  }
  const result = Env.safeParse(values)
  if (result.success) return result.data
  // Names and reasons only: values could be secrets.
  const reasons = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`)
  throw new Error(`Invalid configuration:\n${reasons.join('\n')}`)
}
