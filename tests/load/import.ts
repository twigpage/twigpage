import { readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { ServerTarget } from '../../apps/server/src/imports/target.ts'
import { createTemplate, createTestApp, dropTemplate, type TestApp } from '../../apps/server/test/harness.ts'

/**
 * Load run of an import through the real server: route, job, target, database and S3, against the fake source of
 * the importers package without its rate limit. The workspace holds a page with 10,000 blocks, a database with 2,000
 * rows, 40 properties and relations, and 500 pages with 2,000 small images. A second run must change nothing.
 *
 *   TWIGPAGE_TEST_RUN=load_import node --import tsx tests/load/import.ts --blocks 10000 --rows 2000 --pages 500
 *
 * Prints the duration, the time of each step, the peak memory of the process and the request count. Needs the
 * services of `deploy/dev.compose.yaml` (another host with TWIGPAGE_DEV_HOST).
 */

const { values } = parseArgs({
  options: {
    blocks: { type: 'string', default: '10000' },
    rows: { type: 'string', default: '2000' },
    properties: { type: 'string', default: '40' },
    pages: { type: 'string', default: '500' },
    images: { type: 'string', default: '2000' },
  },
})

/** The part of a run's API answer this script reads. */
interface ImportRun {
  id: string
  status: string
  error: string | null
  counts: Record<string, number>
  problems: { kind: string; count: number }[]
}

interface FakeSource {
  url: string
  token: string
  requests(): number
  close(): Promise<void>
}

interface FakeOptions {
  rows: number
  bigPage: number
  databaseExtras: number
  gallery: { pages: number; images: number }
}

/** The task database of the fake has 21 properties of its own; the rest are plain extras. */
const OWN_PROPERTIES = 21

/** The importer is found by its folder, so that this file names no product. */
async function startFake(options: FakeOptions): Promise<FakeSource> {
  const src = fileURLToPath(new URL('../../packages/importers/src/', import.meta.url))
  const names = (await readdir(src, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name !== 'common')
    .map((e) => e.name)
  if (names.length !== 1) throw new Error(`Expected one importer, found ${names.join(', ')}`)
  const kit = (await import(`../../packages/importers/test/${names[0]}/testing.ts`)) as {
    startFakeSource: (options: FakeOptions) => Promise<FakeSource>
  }
  return kit.startFakeSource(options)
}

async function sourceName(): Promise<string> {
  const src = fileURLToPath(new URL('../../packages/importers/src/', import.meta.url))
  return (await readdir(src, { withFileTypes: true })).find((e) => e.isDirectory() && e.name !== 'common')!.name
}

/**
 * Time spent in each operation of the server's target, summed: the importer waits on them one after another, so
 * they show where the run spends its time on this side. Requests to the source are the rest.
 */
const targetTime = new Map<string, { calls: number; ms: number }>()
for (const name of Object.getOwnPropertyNames(ServerTarget.prototype)) {
  const descriptor = Object.getOwnPropertyDescriptor(ServerTarget.prototype, name)
  if (name === 'constructor' || typeof descriptor?.value !== 'function') continue
  const original = descriptor.value as (...args: unknown[]) => unknown
  Object.defineProperty(ServerTarget.prototype, name, {
    ...descriptor,
    value: function timed(this: unknown, ...args: unknown[]) {
      const began = performance.now()
      const record = () => {
        const entry = targetTime.get(name) ?? { calls: 0, ms: 0 }
        entry.calls++
        entry.ms += performance.now() - began
        targetTime.set(name, entry)
      }
      const result = original.apply(this, args)
      if (result instanceof Promise) return result.finally(record)
      record()
      return result
    },
  })
}

const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`

interface Measured {
  run: ImportRun
  seconds: number
  steps: [string, number][]
  peakRss: number
  peakHeap: number
}

/** Starts a run over the API and watches it until it ends: steps from the run's row, memory of this process. */
async function measured(app: TestApp, start: () => Promise<ImportRun>): Promise<Measured> {
  const began = performance.now()
  const run = await start()
  const steps = new Map<string, number>()
  let step = ''
  let stepSince = began
  let peakRss = 0
  let peakHeap = 0
  const sample = async () => {
    const memory = process.memoryUsage()
    peakRss = Math.max(peakRss, memory.rss)
    peakHeap = Math.max(peakHeap, memory.heapUsed)
    const row = await app.ctx.db
      .selectFrom('import_runs')
      .select(['step', 'status'])
      .where('id', '=', run.id)
      .executeTakeFirstOrThrow()
    const now = performance.now()
    const current = row.step ?? ''
    if (current !== step) {
      if (step) steps.set(step, (steps.get(step) ?? 0) + (now - stepSince) / 1000)
      step = current
      stepSince = now
    }
    return row.status
  }
  const timer = setInterval(() => void sample().catch(() => {}), 250)
  await app.settle()
  clearInterval(timer)
  await sample()
  const end = performance.now()
  if (step) steps.set(step, (steps.get(step) ?? 0) + (end - stepSince) / 1000)
  return {
    run,
    seconds: (end - began) / 1000,
    steps: [...steps],
    peakRss,
    peakHeap,
  }
}

async function main() {
  await createTemplate()
  const fake = await startFake({
    rows: Number(values.rows),
    bigPage: Number(values.blocks),
    databaseExtras: Math.max(0, Number(values.properties) - OWN_PROPERTIES),
    gallery: { pages: Number(values.pages), images: Number(values.images) },
  })
  const source = await sourceName()
  let app: TestApp | undefined
  try {
    app = await createTestApp({
      storage: 's3',
      config: {
        OUTBOUND_ALLOW: '127.0.0.1',
        IMPORT_API_URLS: `${source}=${fake.url}`,
        IMPORT_REQUESTS_PER_SECOND: '100000',
        DATABASE_POOL_SIZE: '20',
      },
    })
    const admin = await app.user('Alice', { admin: true })
    const spaceId = await app.space({ [admin.id]: 'full' })
    const start = async () => {
      const reply = await admin.request('POST', '/admin/imports', { source, token: fake.token, spaceId })
      if (reply.status !== 201) throw new Error(`Start refused: ${reply.status} ${JSON.stringify(reply.body)}`)
      return reply.body as ImportRun
    }

    for (const label of ['first run', 'second run (nothing changed)']) {
      const requestsBefore = fake.requests()
      targetTime.clear()
      const result = await measured(app, start)
      const run = (await admin.ok('GET', `/admin/imports/${result.run.id}`)) as ImportRun
      console.log(`\n${label}: ${run.status}${run.error ? ` (${run.error})` : ''} in ${result.seconds.toFixed(1)} s`)
      console.log(`  counts: ${JSON.stringify(run.counts)}`)
      console.log(`  requests to the source: ${fake.requests() - requestsBefore}`)
      console.log(`  peak memory of the process: rss ${mb(result.peakRss)}, heap ${mb(result.peakHeap)}`)
      for (const [step, seconds] of result.steps) console.log(`  step ${step}: ${seconds.toFixed(1)} s`)
      const byTime = [...targetTime].sort((a, b) => b[1].ms - a[1].ms).slice(0, 8)
      for (const [name, { calls, ms }] of byTime)
        console.log(
          `  target.${name}: ${(ms / 1000).toFixed(1)} s in ${calls} calls (${(ms / calls).toFixed(1)} ms each)`,
        )
      const kinds = run.problems.map((p) => `${p.kind} ${p.count}`)
      console.log(`  problems: ${kinds.join(', ') || 'none'}`)
      if (run.status !== 'succeeded') process.exitCode = 1
    }
  } finally {
    await app?.close()
    await fake.close()
    await dropTemplate()
  }
}

await main()
