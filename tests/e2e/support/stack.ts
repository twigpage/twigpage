import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

/**
 * Starts the real application for end-to-end tests: the server on a fresh database, which also delivers the built web app
 * with all its security headers, as in production, and the test sign-in provider. Reusable from any Playwright config or script:
 *
 *   const stack = await startStack()
 *   ... stack.webUrl ...
 *   await stack.stop()
 */

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const BIN = join(ROOT, 'node_modules/.bin')

export interface Stack {
  webUrl: string
  serverUrl: string
  issuer: string
  databaseName: string
  /** Process ids, so that a crashed run can be cleaned up by hand. */
  pids: number[]
  stop(): Promise<void>
}

/** Whether the web app has changed since this file of its build was written, or the file is missing. */
function isOutdated(built: string): boolean {
  if (!existsSync(built)) return true
  const { mtimeMs } = statSync(built)
  return ['apps/web/src', 'apps/web/public', 'packages/schema/src'].some((folder) =>
    readdirSync(join(ROOT, folder), { recursive: true, withFileTypes: true }).some(
      (entry) => entry.isFile() && statSync(join(entry.parentPath, entry.name)).mtimeMs > mtimeMs,
    ),
  )
}

export interface StackOptions {
  /** Host of the shared test services (PostgreSQL, S3, mail). */
  devHost?: string
  /**
   * Builds the web app into a folder of this run first. Default: only when `apps/web/dist` is missing or older than the
   * sources; otherwise that build is served.
   */
  build?: boolean
  /**
   * `dev` serves the sources through the Vite dev server instead of a build: no build step, and modules are only
   * compiled when a page needs them. Default `built`: the server delivers the build.
   */
  web?: 'built' | 'dev'
  log?: (line: string) => void
}

/** Asks the system for a free port. Small race until the server binds it, acceptable for tests. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.unref()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no port'))))
    })
  })
}

function adminDatabaseUrl(devHost: string) {
  return `postgres://twigpage:twigpage-dev@${devHost}:5440/twigpage`
}

async function dropDatabase(devHost: string, name: string) {
  const client = new pg.Client(adminDatabaseUrl(devHost))
  await client.connect()
  try {
    // FORCE ends connections a killed server may have left behind.
    await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
  } finally {
    await client.end()
  }
}

/** Runs a command to completion; rejects with its output when it fails. */
function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()))
    child.on('error', reject)
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} failed (${code}):\n${output}`)),
    )
  })
}

/** Starts a long-running process and resolves once `ready` matches its output. */
function startProcess(
  name: string,
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  ready: RegExp,
  log: (line: string) => void,
): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let done = false
    const timer = setTimeout(() => finish(new Error(`${name} did not start within 90 s:\n${output}`)), 90_000)
    const finish = (error?: Error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (error) {
        child.kill('SIGKILL')
        reject(error)
      } else resolve(child)
    }
    const onData = (chunk: Buffer) => {
      const text = chunk.toString()
      if (!done) output += text
      for (const line of text.split('\n')) if (line.trim()) log(`[${name}] ${line}`)
      if (ready.test(output)) finish()
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.on('error', (error) => finish(error))
    child.on('exit', (code) => finish(new Error(`${name} exited early (${code}):\n${output}`)))
  })
}

function stopProcess(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    child.kill('SIGTERM')
  })
}

export async function startStack(options: StackOptions = {}): Promise<Stack> {
  const devHost = options.devHost ?? process.env.TWIGPAGE_DEV_HOST ?? '127.0.0.1'
  const log = options.log ?? (() => {})
  const webDir = join(ROOT, 'apps/web')
  const dev = options.web === 'dev'
  const [webPort, oidcPort] = [await freePort(), await freePort()]
  const serverPort = dev ? await freePort() : webPort
  const databaseName = `twigpage_e2e_${randomBytes(5).toString('hex')}`
  const webUrl = `http://localhost:${webPort}`
  const serverUrl = `http://localhost:${serverPort}`

  // A private output folder: other runs or the image build may rebuild `dist` while this run serves it.
  let outDir = join(webDir, 'dist')
  let ownBuild = false
  if (!dev && (options.build ?? isOutdated(join(outDir, 'index.html')))) {
    outDir = join(ROOT, 'node_modules/.cache/twigpage-e2e', databaseName)
    ownBuild = true
    const target = outDir
    await run(
      join(BIN, 'vite'),
      ['build', '--logLevel', 'warn', '--outDir', target, '--emptyOutDir'],
      webDir,
      process.env,
    ).catch((error: unknown) => {
      rmSync(target, { recursive: true, force: true })
      throw error
    })
  }

  const children: ChildProcess[] = []
  const stop = async () => {
    await Promise.all(children.map(stopProcess))
    if (ownBuild) rmSync(outDir, { recursive: true, force: true })
    await dropDatabase(devHost, databaseName)
  }
  try {
    children.push(
      await startProcess(
        'server',
        join(BIN, 'tsx'),
        ['src/dev/start.ts'],
        join(ROOT, 'apps/server'),
        {
          ...process.env,
          TWIGPAGE_DEV_HOST: devHost,
          TWIGPAGE_DEV_DATABASE: databaseName,
          TWIGPAGE_DEV_OIDC_PORT: String(oidcPort),
          TWIGPAGE_DEV_PUBLIC_URL: webUrl,
          PORT: String(serverPort),
          ...(dev ? {} : { WEB_ROOT: outDir, TRUST_PROXY: '0' }),
          LOG_LEVEL: 'warn',
        },
        /Twigpage development server/,
        log,
      ),
    )
    if (dev)
      children.push(
        await startProcess(
          'web',
          join(BIN, 'vite'),
          ['--host', 'localhost', '--port', String(webPort), '--strictPort', '--bypass-lock'],
          webDir,
          // Without colours the address in the start message can be matched.
          { ...process.env, TWIGPAGE_SERVER_URL: serverUrl, NO_COLOR: '1', FORCE_COLOR: '0' },
          new RegExp(`localhost:${webPort}`),
          log,
        ),
      )
  } catch (error) {
    await stop()
    throw error
  }
  return {
    webUrl,
    serverUrl,
    issuer: `http://localhost:${oidcPort}`,
    databaseName,
    pids: children.map((c) => c.pid ?? 0),
    stop,
  }
}
