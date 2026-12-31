import { AsyncLocalStorage } from 'node:async_hooks'
import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import {
  type Attributes,
  type Context,
  defaultTextMapGetter,
  type Histogram,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api'
import { type ExportResult, ExportResultCode, W3CTraceContextPropagator } from '@opentelemetry/core'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { defaultResource, resourceFromAttributes } from '@opentelemetry/resources'
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from '@opentelemetry/sdk-trace'
import type { FastifyRequest } from 'fastify'
import type { LogEvent } from 'kysely'
import type { Logger } from 'pino'
import type { Config } from '../config.ts'
import { newId } from '../core/ids.ts'
import { isInternalRequest } from '../core/internal.ts'
import type { Details, Gauge, StepKind, Telemetry } from '../core/telemetry.ts'
import { describe } from './statement.ts'

/*
 * The part that needs OpenTelemetry's packages, loaded only when it is switched on (see `index.ts`).
 *
 * Nothing is registered with OpenTelemetry's global API. Libraries that use it (pg-boss does) would otherwise send
 * spans of their own, with error messages in them, and we could not promise what leaves the server.
 */

/** Batches that may be on their way at the same time. With a collector that hangs, this bounds the memory. */
const MAX_REQUESTS = 4
/** Time for the last batch when the server stops. */
const STOP_MS = 2000
/** After a warning about the collector, the next one comes at the earliest after this time. */
const WARN_EVERY_MS = 3_600_000

/** Checks of the platform every few seconds say nothing, and event streams stay open for hours. */
const LEFT_OUT = new Set(['/healthz', '/readyz', '/api/v1/events'])
const PAGE_ROUTE = /^\/api\/v1\/pages\/:id(\/|$)/
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** Seconds. From a short query to a long publishing run. */
const BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300]

interface StepInfo {
  metric: string
  description: string
  /** Attribute that holds the step's name. */
  label?: string
  /** First part of the span's name, if it is not the kind. */
  title?: string
  spanKind?: SpanKind
  attributes?: Attributes
}
const STEPS: Record<StepKind, StepInfo> = {
  job: {
    metric: 'twigpage.job.duration',
    description: 'Background jobs',
    label: 'twigpage.job.name',
    spanKind: SpanKind.CONSUMER,
  },
  'document.load': { metric: 'twigpage.document.load.duration', description: 'Opening a document for live editing' },
  'document.save': { metric: 'twigpage.document.save.duration', description: 'Saving an open document' },
  'worker.task': {
    metric: 'twigpage.worker.task.duration',
    description: 'Tasks of the document workers, including the time in the queue',
    label: 'twigpage.worker.task',
  },
  'webhook.send': {
    metric: 'twigpage.webhook.duration',
    description: 'Attempts to deliver to a webhook',
    label: 'twigpage.webhook.event',
    spanKind: SpanKind.CLIENT,
  },
  'publish.run': { metric: 'twigpage.publish.duration', description: 'Publishing runs' },
  'publish.part': {
    metric: 'twigpage.publish.part.duration',
    description: 'Parts of publishing runs: collect, build, upload',
    label: 'twigpage.publish.part',
  },
  'mcp.tool': {
    metric: 'mcp.server.operation.duration',
    description: 'Tool calls of agents',
    label: 'gen_ai.tool.name',
    title: 'tools/call',
    attributes: { 'mcp.method.name': 'tools/call' },
  },
}

const GAUGES: Record<Gauge, { metric: string; description: string; attributes?: Attributes }> = {
  documents: { metric: 'twigpage.documents.open', description: 'Documents open for live editing' },
  connections: { metric: 'twigpage.editor.connections', description: 'Connections of editors to documents' },
  'worker.busy': { metric: 'twigpage.worker.tasks.running', description: 'Document workers at work' },
  'worker.waiting': { metric: 'twigpage.worker.tasks.waiting', description: 'Tasks waiting for a document worker' },
  'db.used': {
    metric: 'db.client.connection.count',
    description: 'Connections to PostgreSQL',
    attributes: { 'db.client.connection.state': 'used' },
  },
  'db.idle': {
    metric: 'db.client.connection.count',
    description: 'Connections to PostgreSQL',
    attributes: { 'db.client.connection.state': 'idle' },
  },
  'db.waiting': { metric: 'db.client.connection.pending_requests', description: 'Waiting for a connection' },
}

const DETAILS: Record<keyof Details, string> = {
  pageId: 'twigpage.page.id',
  siteId: 'twigpage.site.id',
  bytes: 'twigpage.document.bytes',
  waitedMs: 'twigpage.worker.waited_ms',
  status: 'http.response.status_code',
  pages: 'twigpage.publish.pages',
  uploaded: 'twigpage.publish.uploaded',
  deleted: 'twigpage.publish.deleted',
  failed: 'error.type',
}
function attributesOf(details: Details = {}): Attributes {
  const attributes: Attributes = {}
  for (const [key, value] of Object.entries(details)) attributes[DETAILS[key as keyof Details]] = value
  return attributes
}

/** A code or the name of the class. Never the message: it can quote titles, addresses or values of a statement. */
function errorType(error: unknown): string {
  const { code, reason, name } = (error ?? {}) as { code?: unknown; reason?: unknown; name?: unknown }
  for (const value of [code, reason, name]) if (typeof value === 'string' && /^[\w.-]{1,50}$/.test(value)) return value
  return 'error'
}

/** What runs at the moment. Timers and listeners may carry it on after its end; `open` tells. */
interface Active {
  context: Context
  span: Span
  open: boolean
}

/** Tells once that the collector cannot be reached, and once that it can be again. */
class Reachability {
  readonly #log: Logger
  readonly #collector: string
  readonly #failing = new Set<string>()
  #warnedAt = Number.NEGATIVE_INFINITY
  #warned = false

  constructor(log: Logger, collector: string) {
    this.#log = log
    this.#collector = collector
  }

  report(signal: string, result: ExportResult): void {
    if (result.code === ExportResultCode.SUCCESS) {
      this.#failing.delete(signal)
      if (this.#failing.size > 0 || !this.#warned) return
      this.#warned = false
      this.#log.info({ collector: this.#collector }, 'Traces and metrics reach the collector again')
      return
    }
    this.#failing.add(signal)
    if (this.#warned || performance.now() - this.#warnedAt < WARN_EVERY_MS) return
    this.#warned = true
    this.#warnedAt = performance.now()
    // Without the answer of the collector, which the error also holds.
    const { code, message } = (result.error ?? {}) as { code?: unknown; message?: string }
    this.#log.warn(
      { collector: this.#collector, signal, code, reason: message },
      'Traces and metrics do not reach the collector; they are dropped until it answers. This is logged only once',
    )
  }
}

export function startTelemetry(config: Config, log: Logger, version: string): Telemetry {
  const endpoint = config.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, '')
  const agent = endpoint.startsWith('https:') ? new HttpsAgent({ keepAlive: true }) : new HttpAgent({ keepAlive: true })
  const storage = new AsyncLocalStorage<Active>()
  const reachability = new Reachability(log, new URL(endpoint).host)

  const exporterOptions = (signal: string) => ({
    url: `${endpoint}/v1/${signal}`,
    headers: config.OTEL_EXPORTER_OTLP_HEADERS,
    timeoutMillis: config.OTEL_EXPORTER_OTLP_TIMEOUT,
    concurrencyLimit: MAX_REQUESTS,
    httpAgentOptions: () => agent,
  })
  /** The SDK keeps failures to itself, so they are noticed here. */
  function watch<T>(signal: string, exporter: { export(items: T, done: (result: ExportResult) => void): void }): void {
    const send = exporter.export.bind(exporter)
    exporter.export = (items, done) =>
      send(items, (result) => {
        storage.exit(() => reachability.report(signal, result))
        done(result)
      })
  }
  const spans = new OTLPTraceExporter(exporterOptions('traces'))
  const metrics = new OTLPMetricExporter(exporterOptions('metrics'))
  watch('traces', spans)
  watch('metrics', metrics)

  // No detectors: they would add the host name, the command line and the account the process runs under.
  const resource = defaultResource().merge(
    resourceFromAttributes({
      'service.name': config.OTEL_SERVICE_NAME,
      'service.version': version,
      'service.instance.id': newId(),
    }),
  )
  const tracers = new TracerProvider({
    resource,
    // A caller that traces decides for its requests; all others are chosen by the ratio.
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(config.OTEL_TRACES_SAMPLER_ARG) }),
    // Holds 2048 spans at most and drops what comes on top.
    spanProcessors: [new BatchSpanProcessor({ exporter: spans })],
  })
  const interval = config.OTEL_METRIC_EXPORT_INTERVAL
  const meters = new MeterProvider({
    resource,
    readers: [
      new PeriodicExportingMetricReader({
        exporter: metrics,
        exportIntervalMillis: interval,
        exportTimeoutMillis: Math.min(interval, 30_000),
      }),
    ],
  })
  const tracer = tracers.getTracer('twigpage', version)
  const meter = meters.getMeter('twigpage', version)
  const propagator = new W3CTraceContextPropagator()

  const histogram = (name: string, description: string): Histogram =>
    meter.createHistogram(name, { description, unit: 's', advice: { explicitBucketBoundaries: BUCKETS } })
  const requestTime = histogram('http.server.request.duration', 'HTTP requests')
  const queryTime = histogram(
    'db.client.operation.duration',
    'Statements of PostgreSQL, without waiting for a connection',
  )
  const stepTime = Object.fromEntries(
    Object.entries(STEPS).map(([kind, info]) => [kind, histogram(info.metric, info.description)]),
  ) as Record<StepKind, Histogram>

  const requests = new WeakMap<FastifyRequest, Active>()
  const begin = (name: string, kind: SpanKind, attributes: Attributes, parent: Context): Active => {
    const span = tracer.startSpan(name, { kind, attributes }, parent)
    return { span, context: trace.setSpan(parent, span), open: true }
  }
  const finish = (active: Active, failed: string | undefined): void => {
    active.open = false
    if (failed !== undefined) active.span.setAttribute('error.type', failed).setStatus({ code: SpanStatusCode.ERROR })
    active.span.end()
  }
  /** Where a new span belongs: below what runs now, or, if that has ended or there is nothing, in a new trace. */
  const here = (): Context => {
    const active = storage.getStore()
    return active?.open ? active.context : ROOT_CONTEXT
  }

  return {
    async step({ kind, name, details, root }, run) {
      const info = STEPS[kind]
      const common: Attributes = { ...info.attributes, ...(info.label && name ? { [info.label]: name } : {}) }
      const active = begin(
        [info.title ?? kind, name].filter(Boolean).join(' '),
        info.spanKind ?? SpanKind.INTERNAL,
        { ...common, ...attributesOf(details) },
        root ? ROOT_CONTEXT : here(),
      )
      const started = performance.now()
      let failed: string | undefined
      try {
        return await storage.run(active, () =>
          run((more) => {
            failed = more.failed ?? failed
            active.span.setAttributes(attributesOf(more))
          }),
        )
      } catch (error) {
        failed = errorType(error)
        throw error
      } finally {
        finish(active, failed)
        stepTime[kind].record((performance.now() - started) / 1000, {
          ...common,
          ...(failed === undefined ? {} : { 'error.type': failed }),
        })
      }
    },

    gauge(name, read) {
      const { metric, description, attributes } = GAUGES[name]
      meter
        .createObservableUpDownCounter(metric, { description })
        .addCallback((result) => result.observe(read(), attributes))
    },

    attach(http) {
      http.addHook('onRequest', (request, reply, done) => {
        // The pattern of the route, never the address: that holds search words, file names and ids of secrets.
        const route = request.routeOptions.url
        if (route !== undefined && LEFT_OUT.has(route)) return done()
        // Requests of the MCP server to the API in this process belong to the tool call that makes them.
        const internal = isInternalRequest(request.headers)
        const common: Attributes = {
          'http.request.method': request.method,
          ...(route === undefined ? {} : { 'http.route': route }),
        }
        const { id } = (request.params ?? {}) as { id?: unknown }
        const isPage = route !== undefined && PAGE_ROUTE.test(route) && typeof id === 'string' && UUID.test(id)
        const active = begin(
          route === undefined ? request.method : `${request.method} ${route}`,
          internal ? SpanKind.INTERNAL : SpanKind.SERVER,
          { ...common, ...(isPage ? attributesOf({ pageId: id }) : {}) },
          internal ? here() : propagator.extract(ROOT_CONTEXT, request.headers, defaultTextMapGetter),
        )
        requests.set(request, active)
        const started = performance.now()
        const { raw } = reply
        // Comes after every answer, also a hijacked one, and when the client has gone.
        raw.once('close', () => {
          const status = raw.headersSent ? { 'http.response.status_code': raw.statusCode } : {}
          const failed = raw.headersSent && raw.statusCode >= 500 ? String(raw.statusCode) : undefined
          active.span.setAttributes(status)
          if (!raw.writableFinished) active.span.setAttribute('twigpage.http.aborted', true)
          finish(active, failed)
          // Counted once: the request to the MCP server is the one that came in.
          if (!internal)
            requestTime.record((performance.now() - started) / 1000, {
              ...common,
              ...status,
              ...(failed === undefined ? {} : { 'error.type': failed }),
            })
        })
        storage.run(active, done)
      })
      // Reading the body and sending the answer end in events of the socket, which know nothing of the request.
      const resume = (request: FastifyRequest, done: () => void): void => {
        const active = requests.get(request)
        if (active) storage.run(active, done)
        else done()
      }
      http.addHook('preValidation', (request, _reply, done) => resume(request, done))
      http.addHook('onResponse', (request, _reply, done) => resume(request, done))
    },

    query(event: LogEvent) {
      const { operation, table } = describe(event.query)
      const failed = event.level === 'error' ? errorType(event.error) : undefined
      const attributes: Attributes = {
        'db.system.name': 'postgresql',
        'db.operation.name': operation,
        ...(table ? { 'db.collection.name': table } : {}),
        ...(failed === undefined ? {} : { 'error.type': failed }),
      }
      queryTime.record(event.queryDurationMillis / 1000, attributes)
      // Only as part of something: statements that run on their own all the time would be traces without meaning.
      const active = storage.getStore()
      if (!active?.open || !active.span.isRecording()) return
      const end = Date.now()
      const span = tracer.startSpan(
        table ? `${operation} ${table}` : operation,
        { kind: SpanKind.CLIENT, attributes, startTime: end - event.queryDurationMillis },
        active.context,
      )
      if (failed !== undefined) span.setStatus({ code: SpanStatusCode.ERROR })
      span.end(end)
    },

    logFields(): Record<string, string> {
      const active = storage.getStore()
      if (!active) return {}
      const { traceId, spanId } = active.span.spanContext()
      return { trace_id: traceId, span_id: spanId }
    },

    async stop() {
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_MS)
      })
      await Promise.race([Promise.allSettled([tracers.shutdown(), meters.shutdown()]), timeout])
      clearTimeout(timer)
      agent.destroy()
    },
  }
}
