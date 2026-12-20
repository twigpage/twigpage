import pg from 'pg'

/**
 * Settings for development against the services of `deploy/dev.compose.yaml`. Everything can be overridden with the
 * real variable names (for example `PUBLIC_URL`); the `TWIGPAGE_DEV_*` variables cover the usual cases:
 *
 * - `TWIGPAGE_DEV_HOST`: host of PostgreSQL, storage and mail (default `127.0.0.1`).
 * - `TWIGPAGE_DEV_PUBLIC_HOST`: host name the browser uses for the app and the test sign-in (default `localhost`).
 * - `TWIGPAGE_DEV_PUBLIC_URL`: address of the web app in the browser (default `http://<public host>:5173`, the Vite
 *   dev server, which forwards `/api` to this server).
 * - `TWIGPAGE_DEV_OIDC_PORT`, `TWIGPAGE_DEV_OIDC_ISSUER`: port and address of the test sign-in provider (default
 *   `http://<public host>:3001`). The server must reach that address as well.
 */
export interface DevSettings {
  env: Record<string, string>
  oidcPort: number
  adminDatabaseUrl: string
  databaseName: string
}

export const DEV_CLIENT_ID = 'twigpage-dev'
/** Fixed so that secrets entered in the app survive restarts. Only for development. */
const DEV_MASTER_KEY = Buffer.alloc(32, 'twigpage-development-only').toString('base64')

export function devSettings(source: Record<string, string | undefined> = process.env): DevSettings {
  const host = source.TWIGPAGE_DEV_HOST ?? '127.0.0.1'
  const publicHost = source.TWIGPAGE_DEV_PUBLIC_HOST ?? 'localhost'
  const oidcPort = Number(source.TWIGPAGE_DEV_OIDC_PORT ?? 3001)
  const publicUrl = (source.TWIGPAGE_DEV_PUBLIC_URL ?? `http://${publicHost}:5173`).replace(/\/+$/, '')
  const databaseName = source.TWIGPAGE_DEV_DATABASE ?? 'twigpage_dev'
  const adminDatabaseUrl = `postgres://twigpage:twigpage-dev@${host}:5440/twigpage`
  const defaults: Record<string, string> = {
    NODE_ENV: 'development',
    HOST: '0.0.0.0',
    PORT: '3000',
    PUBLIC_URL: publicUrl,
    // The Vite dev server forwards requests and says who the browser is.
    TRUST_PROXY: '1',
    WEB_ROOT: '',
    LOG_LEVEL: 'info',
    DATABASE_URL: `postgres://twigpage:twigpage-dev@${host}:5440/${databaseName}`,
    MASTER_KEY: DEV_MASTER_KEY,
    OIDC_ISSUER: (source.TWIGPAGE_DEV_OIDC_ISSUER ?? `http://${publicHost}:${oidcPort}`).replace(/\/+$/, ''),
    OIDC_CLIENT_ID: DEV_CLIENT_ID,
    OIDC_ALLOW_HTTP: 'true',
    OIDC_LABEL: 'Sign in with the test provider',
    ADMIN_GROUPS: 'twigpage-admins',
    S3_ENDPOINT: `http://${host}:5441`,
    S3_BUCKET: 'twigpage-dev',
    S3_ACCESS_KEY: 'twigpage-dev',
    S3_SECRET_KEY: 'twigpage-dev-secret',
    SMTP_URL: `smtp://${host}:5443`,
    MAIL_FROM: 'Twigpage <twigpage@example.com>',
    // Folder targets of publishing sites; empty switches them off. End-to-end tests set their own folder.
    PUBLISH_FOLDER: '',
    PUBLISH_DELAY_SECONDS: '5',
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(defaults)) env[key] = source[key] ?? value
  return { env, oidcPort, adminDatabaseUrl, databaseName }
}

/** Creates the development database on first use. */
export async function ensureDatabase(settings: DevSettings, { fresh = false } = {}): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(settings.databaseName)) throw new Error('TWIGPAGE_DEV_DATABASE must be a plain name')
  const client = new pg.Client({ connectionString: settings.adminDatabaseUrl })
  await client.connect()
  try {
    if (fresh) await client.query(`drop database if exists ${settings.databaseName} with (force)`)
    const { rowCount } = await client.query('select 1 from pg_database where datname = $1', [settings.databaseName])
    if (!rowCount) await client.query(`create database ${settings.databaseName}`)
  } finally {
    await client.end()
  }
}
