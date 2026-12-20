import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CreatedWebhook } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config.ts'
import { connect, typeInto } from '../docs/helpers.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { mcpClient } from '../mcp/client.ts'
import { type PublishTest, paragraph, publishTest } from '../publishing/support.ts'
import { Receiver } from '../webhooks/receiver.ts'
import { Collector, type ReceivedPoint, type ReceivedSpan } from './collector.ts'

const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> => {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Waited too long for: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Packages of OpenTelemetry's SDK that were loaded since the start of this file. The API alone is part of pg-boss. */
const loaded = new Set<string>()
const hooks = registerHooks({
  load(url, context, next) {
    const name = /@opentelemetry\/([\w-]+)\//.exec(url)?.[1]
    if (name && name !== 'api') loaded.add(name)
    return next(url, context)
  },
})
afterAll(() => hooks.deregister())

// First, because packages stay loaded.
describe('switched off', () => {
  it('loads nothing of OpenTelemetry, connects nowhere and adds nothing to the log', async () => {
    const collector = await new Collector().start()
    const lines: string[] = []
    const app = await createTestApp({
      listen: true,
      logTo: { write: (line) => void lines.push(line) },
      config: { LOG_LEVEL: 'debug', OTEL_SERVICE_NAME: 'unused', OTEL_METRIC_EXPORT_INTERVAL: '20' },
    })
    const user = await app.user('Somebody')
    const spaceId = await app.space({ [user.id]: 'full' })
    await user.ok('POST', '/pages', { spaceId, parentId: null, title: 'A page', markdown: 'Text' })
    await app.settle()
    await app.close()
    await collector.stop()

    expect([...loaded]).toEqual([])
    expect(collector.connections).toBe(0)
    expect(lines.some((line) => line.includes('"Request"'))).toBe(true)
    expect(lines.filter((line) => line.includes('trace_id'))).toEqual([])
  })
})

describe('switched on', () => {
  // Words that occur nowhere else, so that a search in everything received proves something.
  const SECRET = {
    title: 'Quittenzwieback',
    content: 'Haselnussbrezel',
    typed: 'Zwetschgenknödel',
    search: 'Moltebeerenschnaps',
    person: 'Friedeberta Ostermeyerin',
    file: 'stachelbeerkompott',
    comment: 'Holunderpfannkuchen',
    webhook: 'Sanddornhaken',
    header: 'Basic c2VjcmV0OnBhc3N3b3Jk',
    callerQuery: 'Mirabellenfladen',
  }
  let collector: Collector
  let receiver: Receiver
  let test: PublishTest
  let app: TestApp
  let person: TestUser
  let token: string
  let hook: CreatedWebhook
  let pageId: string
  let siteId: string
  const lines: Record<string, unknown>[] = []
  const trace = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
  const caller = '1122334455667788'
  let spans: ReceivedSpan[]
  let points: ReceivedPoint[]

  const named = (name: string) => spans.filter((span) => span.name === name)
  const point = (metric: string, attributes: Record<string, unknown> = {}) =>
    points.find(
      (p) => p.metric === metric && Object.entries(attributes).every(([key, value]) => p.attributes[key] === value),
    )

  beforeAll(async () => {
    collector = await new Collector().start()
    receiver = await new Receiver().start()
    test = await publishTest({
      listen: true,
      admin: SECRET.person,
      logTo: { write: (line) => void lines.push(JSON.parse(line)) },
      config: {
        LOG_LEVEL: 'debug',
        OUTBOUND_ALLOW: '127.0.0.1',
        OTEL_EXPORTER_OTLP_ENDPOINT: `${collector.url}/`,
        OTEL_EXPORTER_OTLP_HEADERS: `authorization=${encodeURIComponent(SECRET.header)},x-team=wiki`,
        OTEL_SERVICE_NAME: 'team-wiki',
        OTEL_METRIC_EXPORT_INTERVAL: '200',
      },
    })
    app = test.app
    person = test.admin
    token = await person.token()

    hook = await person.ok<CreatedWebhook>('POST', '/webhooks', {
      name: SECRET.webhook,
      url: `${receiver.url}?key=${SECRET.webhook}`,
      events: ['page.created'],
    })
    pageId = (await test.page(SECRET.title, null, [paragraph(SECRET.content)])).id
    const site = await test.site(pageId)
    siteId = site.id
    await test.publish()
    await person.request('GET', `/search?q=${SECRET.search}`)
    await person.request('GET', `/files/${pageId}/${SECRET.file}.pdf`)
    await person.request('GET', `/nothing/${SECRET.title}`)

    // Over a real connection, with a body, from a caller that traces.
    const answer = await fetch(`${app.url}/api/v1/pages/${pageId}/edits?note=${SECRET.callerQuery}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        traceparent: `00-${trace}-${caller}-01`,
      },
      body: JSON.stringify({
        operations: [{ op: 'append', blocks: [paragraph(SECRET.comment)] }],
      }),
    })
    if (!answer.ok) throw new Error(`Editing failed: ${await answer.text()}`)

    const mcp = await mcpClient(app, token)
    await mcp.call('search', { query: SECRET.search })
    await mcp.call('get_page', { pageId: '00000000-0000-7000-8000-000000000000' })
    await mcp.close()

    const editor = connect(app, pageId, { user: person })
    await editor.synced
    expect(typeInto(editor, 0, SECRET.typed)).toBe(true)
    await until('the typed text in the database', async () =>
      (await app.ctx.docs.read(person.actor, pageId, 'markdown')).markdown!.includes(SECRET.typed),
    )
    const open = (metric: string) => collector.points().find((p) => p.metric === metric)?.value
    await until('the open document', () => open('twigpage.documents.open') === 1)
    await until('the editor', () => open('twigpage.editor.connections') === 1)
    editor.destroy()
    await until('the closed document', () => open('twigpage.documents.open') === 0)
    expect(open('twigpage.editor.connections')).toBe(0)
    // An error of the database that quotes a value.
    await sql`select ${SECRET.title}::int`.execute(app.ctx.db).catch(() => {})
    await test.close()
    spans = collector.spans()
    points = collector.points()
  })
  afterAll(async () => {
    await receiver.stop()
    await collector.stop()
  })

  it('loads the packages (which shows that the check above works)', () => {
    expect([...loaded]).toEqual(expect.arrayContaining(['sdk-trace', 'sdk-metrics', 'exporter-trace-otlp-http']))
  })

  it('sends to the collector with the given headers and service name', () => {
    expect(new Set(collector.requests.map(({ path }) => path))).toEqual(new Set(['/v1/traces', '/v1/metrics']))
    for (const { headers, body } of collector.requests) {
      expect(headers.authorization).toBe(SECRET.header)
      expect(headers['x-team']).toBe('wiki')
      expect(body).toContain('"team-wiki"')
    }
  })

  it('reports requests with route, method, status and duration, and the statements below them', () => {
    const [created] = named('POST /api/v1/pages')
    expect(created?.attributes).toMatchObject({
      'http.request.method': 'POST',
      'http.route': '/api/v1/pages',
      'http.response.status_code': 200,
    })
    expect(created?.parentSpanId).toBeUndefined()
    const below = spans.filter((span) => span.parentSpanId === created?.spanId)
    expect(below.map((span) => span.name)).toContain('insert pages')
    for (const span of below) expect(span.ms).toBeLessThanOrEqual(created!.ms + 50)
    expect(named('insert pages')[0]?.attributes).toEqual({
      'db.system.name': 'postgresql',
      'db.operation.name': 'insert',
      'db.collection.name': 'pages',
    })
    expect(
      point('http.server.request.duration', {
        'http.route': '/api/v1/pages',
        'http.request.method': 'POST',
        'http.response.status_code': 200,
      })?.count,
    ).toBe(1)
    expect(point('db.client.operation.duration', { 'db.collection.name': 'pages' })?.count).toBeGreaterThan(0)
    expect(point('db.client.connection.count', { 'db.client.connection.state': 'used' })).toBeDefined()
    // Unknown addresses have no route and must not show up as one.
    expect(point('http.server.request.duration', { 'http.response.status_code': 404 })).toBeDefined()
  })

  it('continues the trace of a caller, also after the body was read', () => {
    const [edit] = named('POST /api/v1/pages/:id/edits')
    expect(edit).toMatchObject({ traceId: trace, parentSpanId: caller })
    expect(edit?.attributes['twigpage.page.id']).toBe(pageId)
    const inside = spans.filter((span) => span.traceId === trace).map((span) => span.name)
    expect(inside).toEqual(expect.arrayContaining(['worker.task edit', 'document.save', 'update page_docs']))
  })

  it('reports jobs, documents, workers, webhooks and publishing', () => {
    const [load] = named('document.load')
    expect(load?.attributes['twigpage.page.id']).toBe(pageId)
    expect(load?.attributes['twigpage.document.bytes']).toBeGreaterThan(0)
    expect(point('twigpage.document.load.duration')?.count).toBeGreaterThan(0)
    expect(point('twigpage.document.save.duration')?.count).toBeGreaterThan(0)
    expect(point('twigpage.worker.task.duration', { 'twigpage.worker.task': 'build' })?.count).toBeGreaterThan(0)
    expect(named('worker.task build')[0]?.attributes['twigpage.worker.waited_ms']).toBeGreaterThanOrEqual(0)

    const [sent] = named('webhook.send page.created')
    expect(receiver.received.length).toBeGreaterThan(0)
    expect(sent?.attributes).toMatchObject({ 'http.response.status_code': 204 })
    const job = spans.find((span) => span.spanId === sent?.parentSpanId)
    expect(job?.name).toMatch(/^job webhooks?\./)
    expect(job?.parentSpanId).toBeUndefined()
    expect(point('twigpage.job.duration', { 'twigpage.job.name': 'publish.run' })?.count).toBeGreaterThan(0)

    const [run] = named('publish.run')
    expect(run?.attributes).toMatchObject({ 'twigpage.site.id': siteId, 'twigpage.publish.pages': 1 })
    const parts = spans.filter((span) => span.parentSpanId === run?.spanId).map((span) => span.name)
    expect(parts).toEqual(expect.arrayContaining(['publish.part collect', 'publish.part build', 'publish.part upload']))
  })

  it('reports tool calls of agents, with the requests they make below them', () => {
    const [search] = named('tools/call search')
    const request = spans.find((span) => span.spanId === search?.parentSpanId)
    expect(request?.name).toBe('POST /mcp')
    expect(spans.find((span) => span.parentSpanId === search?.spanId)?.name).toBe('GET /api/v1/search')
    expect(named('tools/call get_page')[0]).toMatchObject({ status: 2, attributes: { 'error.type': 'not_found' } })
    expect(point('mcp.server.operation.duration', { 'gen_ai.tool.name': 'search' })?.count).toBe(1)
    // Requests the server makes to itself are no requests of clients: only the search from the browser counts.
    expect(point('http.server.request.duration', { 'http.route': '/api/v1/search' })?.count).toBe(1)
  })

  it('adds the ids of the trace to log lines', () => {
    const [edit] = named('POST /api/v1/pages/:id/edits')
    const line = lines.find((entry) => entry['msg'] === 'Request' && entry['route'] === '/api/v1/pages/:id/edits')
    expect(line).toMatchObject({ trace_id: trace, span_id: edit?.spanId })
    expect(lines.find((entry) => entry['msg'] === 'Job done')?.['trace_id']).toMatch(/^[0-9a-f]{32}$/)
  })

  it('sends nothing people wrote, no names, no addresses and no secrets', () => {
    const everything = collector.requests.map(({ body }) => body).join('\n')
    expect(everything.length).toBeGreaterThan(10_000)
    const session = person.cookie.split('=')[1]!
    const forbidden = [
      ...Object.values(SECRET).flatMap((text) => [text, encodeURIComponent(text), ...text.split(' ')]),
      'example.com',
      token,
      session,
      person.csrfToken,
      hook.secret,
      hook.id,
      person.id,
      receiver.url,
      test.folder,
      '?',
    ]
    for (const text of forbidden) expect(everything.toLowerCase(), text).not.toContain(text.toLowerCase())
  })
})

describe('sampling', () => {
  it('sends only the traces of callers that ask for it when the share is 0, and all metrics', async () => {
    const collector = await new Collector().start()
    const app = await createTestApp({
      config: { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, OTEL_TRACES_SAMPLER_ARG: '0' },
    })
    const ask = (traceparent?: string) =>
      app.http.inject({ url: '/api/v1/instance', headers: traceparent ? { traceparent } : {} })
    await ask()
    await ask('00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00')
    await ask('00-0af7651916cd43dd8448eb211c80319d-b7ad6b7169203331-01')
    await ask('not a trace')
    await app.close()
    await collector.stop()
    expect(new Set(collector.spans().map((span) => span.traceId))).toEqual(
      new Set(['0af7651916cd43dd8448eb211c80319d']),
    )
    const requests = collector.points().find((p) => p.metric === 'http.server.request.duration')
    expect(requests?.count).toBe(4)
  })
})

describe('a collector that fails', () => {
  const warnings = (lines: string[]) =>
    lines.map((line) => JSON.parse(line)).filter((line) => line.msg.startsWith('Traces and metrics'))

  async function load(user: TestUser, count: number): Promise<number> {
    const times: number[] = []
    for (let i = 0; i < count; i++) {
      const started = performance.now()
      await user.ok('GET', '/me')
      times.push(performance.now() - started)
    }
    return times.sort((a, b) => a - b)[Math.floor(count / 2)]!
  }

  it('that is away: requests stay fast, one warning, and one line when it is back', async () => {
    const collector = await new Collector().start()
    const { port } = collector
    await collector.stop()
    const lines: string[] = []
    const app = await createTestApp({
      logTo: { write: (line) => void lines.push(line) },
      config: {
        LOG_LEVEL: 'info',
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
        OTEL_EXPORTER_OTLP_TIMEOUT: '100',
        OTEL_METRIC_EXPORT_INTERVAL: '50',
      },
    })
    const user = await app.user('Somebody')
    expect(await load(user, 100)).toBeLessThan(100)
    // Long enough for many reports of metrics and the first batch of spans.
    await pause(6000)
    expect(warnings(lines)).toHaveLength(1)
    expect(warnings(lines)[0]).toMatchObject({ level: 40, collector: `127.0.0.1:${port}`, code: 'ECONNREFUSED' })
    expect(warnings(lines)[0]).not.toHaveProperty('trace_id')

    const back = await new Collector().start(port)
    await load(user, 1)
    await until('the message that it is back', () => warnings(lines).length === 2)
    expect(warnings(lines)[1]).toMatchObject({ level: 30 })
    await app.close()
    await back.stop()
    expect(warnings(lines)).toHaveLength(2)
  })

  it('that hangs: requests stay fast, memory is bounded, and the server still stops in time', async () => {
    const collector = await new Collector().start()
    collector.silent = true
    const app = await createTestApp({
      config: { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, LOG_LEVEL: 'error' },
    })
    const user = await app.user('Somebody')
    // Each request makes several spans: far more than the queue holds.
    expect(await load(user, 1500)).toBeLessThan(100)
    expect(collector.requests.length).toBeGreaterThan(0)
    expect(collector.requests.length).toBeLessThanOrEqual(4)
    const started = performance.now()
    await app.close()
    expect(performance.now() - started).toBeLessThan(6000)
    await collector.stop()
  })

  it('that refuses: says why once, without its answer', async () => {
    const collector = await new Collector().start()
    collector.status = 401
    const lines: string[] = []
    const app = await createTestApp({
      logTo: { write: (line) => void lines.push(line) },
      config: { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, OTEL_METRIC_EXPORT_INTERVAL: '50' },
    })
    await until('several refusals', () => collector.requests.length >= 3)
    await app.close()
    await collector.stop()
    expect(warnings(lines)).toHaveLength(1)
    expect(warnings(lines)[0]).toMatchObject({ code: 401, reason: 'Unauthorized' })
  })
})

describe('settings', () => {
  const base = {
    PUBLIC_URL: 'http://localhost:3000',
    DATABASE_URL: 'postgres://localhost/none',
    MASTER_KEY: Buffer.alloc(32).toString('base64'),
    OIDC_ISSUER: 'http://localhost:9/none',
    OIDC_CLIENT_ID: 'test',
    S3_ENDPOINT: 'http://localhost:9',
    S3_ACCESS_KEY: 'a',
    S3_SECRET_KEY: 'b',
  }

  it('are off by default', () => {
    expect(loadConfig(base)).toMatchObject({ OTEL_EXPORTER_OTLP_ENDPOINT: '', OTEL_EXPORTER_OTLP_HEADERS: {} })
  })

  it('read headers from a file, and never repeat their values in an error', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'twigpage-otel-'))
    const file = join(folder, 'headers')
    try {
      await writeFile(file, 'authorization=Bearer%20abc%3D%3D, x-scope = a=b\n')
      const { OTEL_EXPORTER_OTLP_HEADERS } = loadConfig({ ...base, OTEL_EXPORTER_OTLP_HEADERS_FILE: file })
      expect(OTEL_EXPORTER_OTLP_HEADERS).toEqual({ authorization: 'Bearer abc==', 'x-scope': 'a=b' })
      for (const wrong of ['topsecret', 'a=topsecret%', 'a b=topsecret', 'a=topsecret%0A'])
        try {
          loadConfig({ ...base, OTEL_EXPORTER_OTLP_HEADERS: wrong })
          expect.unreachable(wrong)
        } catch (error) {
          expect((error as Error).message).toContain('OTEL_EXPORTER_OTLP_HEADERS')
          expect((error as Error).message).not.toContain('topsecret')
        }
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('refuse addresses that are none, and shares outside 0 to 1', () => {
    expect(() => loadConfig({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: 'collector:4318' })).toThrow('OTEL_EXPORTER')
    expect(() => loadConfig({ ...base, OTEL_TRACES_SAMPLER_ARG: '10' })).toThrow('OTEL_TRACES_SAMPLER_ARG')
  })
})
