import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { Results, Task } from '../docs/tasks.ts'
import type { FromWorker, ToWorker } from '../publishing/worker.ts'
import { devSettings, ensureDatabase } from './environment.ts'

/**
 * Starts `dist/main.js` with plain `node` against the development services and checks that it answers. Proves that
 * the bundle contains everything and finds its migrations and worker. Exits with 1 on failure.
 */
const settings = devSettings({ ...process.env, TWIGPAGE_DEV_DATABASE: 'twigpage_bundle_check' })
await ensureDatabase(settings, { fresh: true })
// A copy far away from the repository: there the bundle cannot fall back to the repository's packages by accident.
const copy = mkdtempSync(join(tmpdir(), 'twigpage-bundle-'))
process.on('exit', () => rmSync(copy, { recursive: true, force: true }))
cpSync(new URL('../../dist/', import.meta.url), copy, { recursive: true })
const dist = pathToFileURL(`${copy}/`)
const bundle = join(copy, 'main.js')

// OpenTelemetry is off by default and its packages are loaded only when it is on, so it is on here: a package that
// does not work in the bundle would otherwise go unnoticed. This server takes the place of the collector.
const telemetry: string[] = []
const collector = createServer((request, response) => {
  let body = ''
  request.on('data', (chunk: Buffer) => {
    body += chunk.toString()
  })
  request.on('end', () => {
    telemetry.push(`${request.url} ${body}`)
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  })
})
await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))

const child = spawn(process.execPath, [bundle], {
  env: {
    PATH: process.env.PATH ?? '',
    ...settings.env,
    HOST: '127.0.0.1',
    PORT: '0',
    LOG_LEVEL: 'info',
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let output = ''
child.stderr.on('data', (chunk: Buffer) => {
  output += chunk.toString()
})

const fail = (message: string): never => {
  console.error(`Bundle check failed: ${message}\n${output.slice(-4000)}`)
  child.kill('SIGKILL')
  process.exit(1)
}
const timer = setTimeout(() => fail('no answer within 60 seconds'), 60_000)
child.on('exit', (code) => {
  if (!stopping) fail(`the process ended with code ${code}`)
})

let stopping = false
const address = await new Promise<string>((resolve) => {
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString()
    const match = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output)
    if (match) resolve(match[1]!)
  })
})

for (const path of ['/healthz', '/readyz', '/api/v1/instance', '/api/v1/openapi.json']) {
  const response = await fetch(`${address}${path}`)
  if (response.status !== 200) fail(`${path} answered ${response.status}: ${await response.text()}`)
}
const version = ((await (await fetch(`${address}/api/v1/instance`)).json()) as { version: string }).version
if (version === 'development') fail('the version was not set by the build')

// The document worker is its own file next to the bundle. Markdown must arrive as blocks: if the reader fails in the
// bundle, the text is kept without formatting, which would be easy to miss.
const workerFile = new URL('docs-worker.js', dist)
if (existsSync(workerFile)) {
  const worker = new Worker(workerFile)
  let id = 0
  const run = async <T>(task: Task): Promise<T> => {
    const reply = await new Promise<{ result?: T; error?: unknown }>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.postMessage({ id: ++id, task })
    }).catch((error: unknown) => fail(`the document worker failed: ${String(error)}`))
    if (reply.error) fail(`the document worker answered with an error: ${JSON.stringify(reply.error)}`)
    return reply.result as T
  }
  const markdown =
    '# Check\n\nText with **bold**\n\n- one\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n```mermaid\ngraph TD\n```'
  const state = await run<Results['build']>({ kind: 'build', markdown })
  const { blocks } = await run<Results['blocks']>({ kind: 'blocks', state })
  const types = blocks.map((block) => block.type).join(' ')
  if (types !== 'heading paragraph bulletListItem table mermaid') fail(`Markdown was read as: ${types}`)
  await worker.terminate()
}

// The publishing worker loads packages as files; a site with a diagram, a formula and code uses all of them.
const publisher = new Worker(new URL('publish-worker.js', dist))
const published = await new Promise<Extract<FromWorker, { type: 'done' }>['result']>((resolve, reject) => {
  publisher.on('message', (message: FromWorker) => {
    if (message.type === 'done') resolve(message.result)
    else if (message.type === 'failed') reject(new Error(message.message))
  })
  publisher.once('error', reject)
  const text = (value: string) => [{ type: 'text', text: value, styles: {} }]
  publisher.postMessage({
    type: 'build',
    id: 1,
    chromiumPath: process.env.CHROMIUM_PATH ?? '',
    input: {
      site: {
        name: 'Check',
        baseUrl: 'https://docs.example.com/',
        language: 'en',
        logoFileId: null,
        faviconFileId: null,
        accentColor: null,
        footerMarkdown: '',
        filePattern: '{path}.html',
        linkPattern: '{path}',
        noIndex: false,
      },
      pages: [
        {
          id: '00000000-0000-7000-8000-000000000001',
          parentId: null,
          title: 'Check',
          icon: null,
          sourceId: null,
          linkOnly: false,
          updatedAt: null,
          previousPaths: [],
          blocks: [
            { type: 'paragraph', content: text('Everything in one page') },
            { type: 'mermaid', content: text('graph TD; A-->B') },
            { type: 'math', content: text('a^2') },
            { type: 'codeBlock', props: { language: 'typescript' }, content: text('const a: number = 1') },
          ],
        },
      ],
      databaseViews: [],
      previousManifest: null,
    },
  } as unknown as ToWorker)
}).catch((error: unknown) => fail(`the publishing worker failed: ${String(error)}`))
await publisher.terminate()
const paths = published.files.map((file) => file.path)
if (!paths.some((name) => name.includes('pagefind'))) fail(`the published site has no search: ${paths.join(', ')}`)
if (!paths.some((name) => /katex.*\.woff2$/i.test(name))) fail(`the published site has no fonts: ${paths.join(', ')}`)
if (published.warnings.length) fail(`the published site has warnings: ${published.warnings.join('; ')}`)
const html = published.files
  .filter((file) => file.path.endsWith('.html'))
  .map((file) => Buffer.from(file.content ?? []).toString())
if (!html.some((page) => /<svg[^>]+mermaid/i.test(page))) fail('the diagram was not drawn')

stopping = true
child.kill('SIGTERM')
const code = await new Promise<number | null>((resolve) => child.on('exit', resolve))
clearTimeout(timer)
if (code !== 0) fail(`the process stopped with code ${code}`)
collector.close()
collector.closeAllConnections()
if (!telemetry.some((text) => text.startsWith('/v1/traces ') && text.includes('GET /api/v1/instance')))
  fail('no traces arrived')
if (!telemetry.some((text) => text.startsWith('/v1/metrics ') && text.includes('http.server.request.duration')))
  fail('no metrics arrived')
console.log(`Bundle check passed: ${address} answered, version ${version}, clean stop.`)
