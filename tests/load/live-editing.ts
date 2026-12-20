import { type ChildProcess, fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  type Client,
  connect,
  createPage,
  paragraphs,
  setup,
  textOf,
  until,
} from '../../apps/server/test/docs/helpers.ts'
import { createTemplate, createTestApp, dropTemplate, type TestApp } from '../../apps/server/test/harness.ts'
import { generator } from '../chaos/support.ts'

/**
 * Load test for live editing: agents edit pages over the HTTP API while people type over WebSockets, against a
 * server in its own process with production save timings. Every agent edit and every typed word carries a unique
 * marker; at the end the server is stopped and every marker must be stored exactly once. The exit code is 1 if a
 * marker is missing or doubled, if a request fails, or if a time is above its limit (`LIMITS_MS`).
 *
 *   node --import tsx tests/load/live-editing.ts --duration 600 --agents 5 --typists 4 --pages 5
 *
 * `--seed` (or TWIGPAGE_SEED) repeats the decisions of a run: every agent and typist draws from its own generator. The
 * interleaving depends on timing.
 *
 * Needs the services of `deploy/dev.compose.yaml` (another host with TWIGPAGE_DEV_HOST).
 */

const { values } = parseArgs({
  options: {
    duration: { type: 'string', default: '60' },
    agents: { type: 'string', default: '5' },
    typists: { type: 'string', default: '4' },
    pages: { type: 'string', default: '5' },
    /** Multiplies the time limits, for a slower machine. */
    limits: { type: 'string', default: '1' },
    seed: { type: 'string', default: process.env['TWIGPAGE_SEED'] ?? String(Date.now() % 100_000) },
  },
})
const seconds = (text: string): number => {
  const match = /^(\d+(?:\.\d+)?)(s|m)?$/.exec(text)
  if (!match) throw new Error(`Bad duration: ${text} (use seconds, or minutes with "m")`)
  return Number(match[1]) * (match[2] === 'm' ? 60 : 1)
}
const DURATION_S = seconds(values.duration)
const AGENTS = Number(values.agents)
const TYPISTS = Number(values.typists)
const PAGES = Number(values.pages)
const SEED = Number(values.seed)
if (!Number.isSafeInteger(SEED)) throw new Error(`Bad seed: ${values.seed}`)
const LIMIT_FACTOR = Number(values.limits)
if (!(LIMIT_FACTOR > 0)) throw new Error(`Bad factor for the limits: ${values.limits}`)
const KEY_INTERVAL_MS = 100
const AGENT_PAUSE_MS = 1000

const CHILD = fileURLToPath(new URL('../../apps/server/test/docs/child-server.ts', import.meta.url))
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
type Random = ReturnType<typeof generator>
const jitter = (rng: Random, ms: number) => ms * (0.5 + rng.next())

class Series {
  readonly values: number[] = []
  add(value: number) {
    this.values.push(value)
  }
  /** The value below which `percent` of the samples lie; 0 without samples. */
  percentile(percent: number): number {
    const sorted = [...this.values].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.floor((percent / 100) * sorted.length))] ?? 0
  }
  summary(): string {
    if (this.values.length === 0) return 'no samples'
    const at = (p: number) => this.percentile(p).toFixed(1)
    return `n=${this.values.length} p50=${at(50)} p90=${at(90)} p99=${at(99)} max=${at(100)} ms`
  }
}

const stats = {
  agentRead: new Series(),
  agentEdit: new Series(),
  /** From the start of an agent's request until a connected client sees the new text. */
  agentToClient: new Series(),
  /** From a keystroke until the server confirmed it (Hocuspocus sync status). */
  keystrokeAck: new Series(),
  loopP50: new Series(),
  loopP99: new Series(),
  loopMax: new Series(),
  staleRetries: 0,
  errors: [] as string[],
}

/**
 * Times above these are a failure. They are about ten times what a busy machine with default options measures, because
 * the test is to find changes that make editing slow, not a machine that had a bad minute. Percentiles instead of the
 * maximum for the same reason.
 */
const LIMITS_MS: { name: string; series: Series; percentile: number; limit: number }[] = [
  { name: 'agent read', series: stats.agentRead, percentile: 90, limit: 500 },
  { name: 'agent edit', series: stats.agentEdit, percentile: 90, limit: 1000 },
  { name: 'agent to client', series: stats.agentToClient, percentile: 90, limit: 1500 },
  { name: 'keystroke ack', series: stats.keystrokeAck, percentile: 50, limit: 50 },
  { name: 'keystroke ack', series: stats.keystrokeAck, percentile: 99, limit: 500 },
  { name: 'event loop p99', series: stats.loopP99, percentile: 90, limit: 150 },
]
/** Stopping saves every open page; Docker kills the server 30 s after it asked it to stop. */
const SHUTDOWN_LIMIT_MS = 10_000

/** What was too slow, or was not measured at all although somebody worked. */
function tooSlow(shutdownMs: number): string[] {
  const problems: string[] = []
  for (const { name, series, percentile, limit } of LIMITS_MS) {
    const value = series.percentile(percentile)
    if (value > limit * LIMIT_FACTOR)
      problems.push(`${name}: p${percentile} is ${value.toFixed(1)} ms, the limit is ${limit * LIMIT_FACTOR} ms`)
  }
  if (shutdownMs > SHUTDOWN_LIMIT_MS * LIMIT_FACTOR)
    problems.push(`shutdown: ${shutdownMs.toFixed(0)} ms, the limit is ${SHUTDOWN_LIMIT_MS * LIMIT_FACTOR} ms`)
  if (AGENTS > 0 && stats.agentEdit.values.length === 0) problems.push('no agent edit was measured')
  if (TYPISTS > 0 && stats.keystrokeAck.values.length === 0) problems.push('no keystroke was measured')
  return problems
}

async function startChild(config: object): Promise<{ child: ChildProcess; url: string }> {
  const child = fork(CHILD, [], {
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, TWIGPAGE_CHILD_CONFIG: JSON.stringify(config) },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  const url = await new Promise<string>((resolve, reject) => {
    child.on('message', (message: { type: string; url?: string }) => {
      if (message.type === 'ready' && message.url) resolve(message.url)
    })
    child.on('exit', (code) => reject(new Error(`server exited with ${code}`)))
  })
  return { child, url }
}

function sampleDelay(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    const onMessage = (message: { type: string; p50?: number; p99?: number; max?: number }) => {
      if (message.type !== 'delay') return
      child.off('message', onMessage)
      stats.loopP50.add(message.p50!)
      stats.loopP99.add(message.p99!)
      stats.loopMax.add(message.max!)
      resolve()
    }
    child.on('message', onMessage)
    child.send({ type: 'delay' })
  })
}

interface ContentBlock {
  id: string
  checksum: string
  markdown: string
}

/**
 * Watches one page like a reader and records when agent markers arrive. The minimal diff of an agent edit can split a
 * marker over several Yjs items, so the whole text is checked while markers are pending.
 */
function watchMarkers(client: Client, pending: Map<string, number>) {
  client.fragment.observeDeep(() => {
    if (pending.size === 0) return
    const text = textOf(client.fragment)
    const now = performance.now()
    for (const [marker, started] of pending)
      if (text.includes(marker)) {
        stats.agentToClient.add(now - started)
        pending.delete(marker)
      }
  })
}

async function main() {
  process.env.TWIGPAGE_TEST_RUN = `load${randomBytes(4).toString('hex')}`
  await createTemplate()
  let app: TestApp | undefined
  let server: { child: ChildProcess; url: string } | undefined
  const clients: Client[] = []
  try {
    app = await createTestApp({ config: { SAVE_DEBOUNCE_MS: '2000', SAVE_MAX_DEBOUNCE_MS: '10000' } })
    const { owner, space, grant } = await setup(app)
    const pages: string[] = []
    for (let p = 0; p < PAGES; p++) {
      const intro = paragraphs(...Array.from({ length: 50 }, (_, i) => `Paragraph ${i} of page ${p}, ordinary text.`))
      const typing = Array.from({ length: TYPISTS }, (_, t) => ({
        id: `t${t}`,
        type: 'paragraph' as const,
        content: `Typist ${t}:`,
      }))
      pages.push(await createPage(app, space, { blocks: [...intro, ...typing] }, `Load page ${p}`))
    }
    const tokens: string[] = []
    for (let a = 0; a < AGENTS; a++) {
      const user = await app.user(`Agent ${a}`)
      await grant(user, 'edit')
      tokens.push(await user.token('write'))
    }
    server = await startChild(app.config)
    const target = { ...app, url: server.url } as TestApp
    console.log(
      `server ${server.url}; ${PAGES} pages, ${AGENTS} agents, ${TYPISTS} typists, ${DURATION_S} s; seed ${SEED} (repeat with --seed ${SEED})`,
    )

    const pending = new Map<string, Map<string, number>>()
    for (const pageId of pages) {
      const reader = connect(target, pageId, { user: owner })
      clients.push(reader)
      await reader.synced
      pending.set(pageId, new Map())
      watchMarkers(reader, pending.get(pageId)!)
    }

    const end = performance.now() + DURATION_S * 1000
    const agentMarkers: string[][] = Array.from({ length: AGENTS }, () => [])
    const typistMarkers: string[][] = Array.from({ length: TYPISTS }, () => [])
    const typistPages: string[] = []

    const runAgent = async (a: number) => {
      const rng = generator(SEED * 1000 + a)
      const own = new Map<string, string[]>()
      const request = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
        const response = await fetch(`${server!.url}/api/v1${path}`, {
          method,
          headers: {
            authorization: `Bearer ${tokens[a]}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        return { status: response.status, body: (await response.json()) as T }
      }
      let i = 0
      while (performance.now() < end) {
        const pageId = rng.pick(pages)
        const marker = `Aa${a}x${i++}Z`
        let readStart = performance.now()
        for (let attempt = 0; ; attempt++) {
          readStart = performance.now()
          const read = await request<{ blocks: ContentBlock[] }>('GET', `/pages/${pageId}/content?format=blocks`)
          stats.agentRead.add(performance.now() - readStart)
          if (read.status !== 200) throw new Error(`read ${read.status} ${JSON.stringify(read.body)}`)
          const blocks = read.body.blocks
          const mine = own.get(pageId) ?? []
          const choice = rng.next()
          let operation: object
          if (mine.length > 0 && choice < 0.15) {
            const previous = rng.pick(mine)
            const block = blocks.find((b) => b.markdown.includes(previous))
            if (!block) throw new Error(`marker ${previous} missing on page ${pageId}`)
            operation = { op: 'replace_text', blockId: block.id, find: previous, replace: `${previous} ${marker}` }
          } else if (mine.length > 0 && choice < 0.3) {
            const previous = rng.pick(mine)
            const block = blocks.find((b) => b.markdown.includes(previous))
            if (!block) throw new Error(`marker ${previous} missing on page ${pageId}`)
            operation = {
              op: 'replace',
              blockId: block.id,
              checksum: block.checksum,
              markdown: `${block.markdown.trim()} ${marker}`,
            }
          } else {
            operation = { op: 'insert', after: rng.pick(blocks).id, markdown: `Agent note ${marker}` }
          }
          const started = performance.now()
          if (attempt === 0) pending.get(pageId)!.set(marker, readStart)
          const edit = await request<{ error?: { code: string } }>('POST', `/pages/${pageId}/edits`, {
            operations: [operation],
          })
          stats.agentEdit.add(performance.now() - started)
          if (edit.status === 409 && edit.body.error?.code === 'stale_block' && attempt < 5) {
            stats.staleRetries++
            continue
          }
          if (edit.status >= 300) throw new Error(`edit ${edit.status} ${JSON.stringify(edit.body)}`)
          break
        }
        own.set(pageId, [...(own.get(pageId) ?? []), marker])
        agentMarkers[a]!.push(marker)
        await sleep(jitter(rng, AGENT_PAUSE_MS))
      }
    }

    const runTypist = async (t: number) => {
      const rng = generator(SEED * 1000 + 500 + t)
      const pageId = pages[t % pages.length]!
      typistPages[t] = pageId
      const client = connect(target, pageId, { user: owner })
      clients.push(client)
      await client.synced
      // The text node of the typist's own block; agents never touch it.
      const findText = () => {
        const group = client.fragment.get(0) as unknown as {
          toArray(): { getAttribute(n: string): string; get(i: number): { get(i: number): unknown } }[]
        }
        const container = group.toArray().find((c) => c.getAttribute('id') === `t${t}`)
        return container?.get(0).get(0) as { length: number; insert(at: number, text: string): void } | undefined
      }
      const sent: number[] = []
      let previous = 0
      client.provider.on('unsyncedChanges', ({ number }: { number: number }) => {
        for (let n = number; n < previous; n++) {
          const started = sent.shift()
          if (started !== undefined) stats.keystrokeAck.add(performance.now() - started)
        }
        previous = number
      })
      let i = 0
      while (performance.now() < end) {
        const marker = `Tt${t}x${i++}Z`
        for (const char of ` ${marker}`) {
          const text = findText()
          if (!text) throw new Error(`typist block t${t} missing`)
          sent.push(performance.now())
          client.doc.transact(() => text.insert(text.length, char))
          await sleep(jitter(rng, KEY_INTERVAL_MS))
        }
        typistMarkers[t]!.push(marker)
      }
    }

    const sampler = (async () => {
      let last = performance.now()
      while (performance.now() < end) {
        await sleep(Math.min(10_000, Math.max(0, end - performance.now())))
        await sampleDelay(server!.child)
        if (performance.now() - last >= 60_000) {
          last = performance.now()
          console.log(
            `${Math.round((DURATION_S * 1000 - (end - performance.now())) / 1000)} s: agent edit ${stats.agentEdit.summary()}; keystroke ack ${stats.keystrokeAck.summary()}; loop p99 max ${Math.max(...stats.loopP99.values)} ms`,
          )
        }
      }
    })()

    const results = await Promise.allSettled([
      ...Array.from({ length: AGENTS }, (_, a) => runAgent(a)),
      ...Array.from({ length: TYPISTS }, (_, t) => runTypist(t)),
      sampler,
    ])
    for (const result of results) if (result.status === 'rejected') stats.errors.push(String(result.reason))

    // Everything typed must reach the readers, then the server must store it when it stops.
    const allTyped = typistMarkers.flat()
    await until(() => [...pending.values()].every((p) => p.size === 0), 30_000, 'agent markers at the readers').catch(
      () => {
        const late = [...pending.values()].flatMap((p) => [...p.keys()])
        stats.errors.push(`${late.length} agent markers never reached a reader: ${late.slice(0, 10).join(' ')}`)
      },
    )
    await sleep(500)
    for (const client of clients) client.destroy()
    clients.length = 0
    const stopping = performance.now()
    server.child.kill('SIGTERM')
    await new Promise((resolve) => server!.child.on('exit', resolve))
    const stopMs = performance.now() - stopping
    server = undefined

    let missing = 0
    let duplicated = 0
    // Each marker must appear exactly once in the whole wiki.
    const stored = (await Promise.all(pages.map((p) => app!.ctx.docs.read(owner.actor, p, 'markdown')))).map(
      (c) => c.markdown ?? '',
    )
    const blocks = stored.reduce((sum, markdown) => sum + markdown.split('\n\n').length, 0)
    const all = stored.join('\n')
    for (const marker of [...agentMarkers.flat(), ...allTyped]) {
      const count = all.split(marker).length - 1
      if (count === 0) missing++
      else if (count > 1) duplicated++
    }

    console.log('')
    console.log(`Live editing load test: ${DURATION_S} s, ${AGENTS} agents, ${TYPISTS} typists, ${PAGES} pages`)
    console.log(`agent edits:        ${agentMarkers.flat().length}, stale retries ${stats.staleRetries}`)
    console.log(`typed markers:      ${allTyped.length} (${stats.keystrokeAck.values.length} keystrokes)`)
    console.log(`agent read:         ${stats.agentRead.summary()}`)
    console.log(`agent edit:         ${stats.agentEdit.summary()}`)
    console.log(`agent to client:    ${stats.agentToClient.summary()}`)
    console.log(`keystroke ack:      ${stats.keystrokeAck.summary()}`)
    console.log(`event loop p50:     ${stats.loopP50.summary()} (per 10 s window)`)
    console.log(`event loop p99:     ${stats.loopP99.summary()} (per 10 s window)`)
    console.log(`event loop max:     ${stats.loopMax.summary()} (per 10 s window)`)
    console.log(`shutdown flush:     ${stopMs.toFixed(0)} ms; stored blocks ~${blocks}`)
    console.log(`markers:            ${missing} missing, ${duplicated} duplicated`)
    for (const error of stats.errors) console.log(`error: ${error}`)
    const slow = tooSlow(stopMs)
    for (const problem of slow) console.log(`too slow: ${problem}`)
    process.exitCode = missing + duplicated + stats.errors.length + slow.length > 0 ? 1 : 0
  } finally {
    for (const client of clients) client.destroy()
    if (server) {
      server.child.kill('SIGTERM')
      await new Promise((resolve) => server!.child.on('exit', resolve))
    }
    await app?.close()
    await dropTemplate()
  }
}

await main()
