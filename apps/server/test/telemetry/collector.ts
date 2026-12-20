import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/** The parts of OTLP's JSON the tests look at. */
interface Value {
  stringValue?: string
  intValue?: number | string
  doubleValue?: number
  boolValue?: boolean
}
interface Attribute {
  key: string
  value: Value
}
interface JsonSpan {
  name: string
  traceId: string
  spanId: string
  parentSpanId?: string
  status?: { code?: number }
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes?: Attribute[]
}
interface JsonPoint {
  attributes?: Attribute[]
  count?: number | string
  asInt?: number | string
  asDouble?: number
}
interface JsonMetric {
  name: string
  histogram?: { dataPoints: JsonPoint[] }
  sum?: { dataPoints: JsonPoint[] }
}
interface TraceRequest {
  resourceSpans: { scopeSpans: { spans: JsonSpan[] }[] }[]
}
interface MetricRequest {
  resourceMetrics: { scopeMetrics: { metrics: JsonMetric[] }[] }[]
}
export type Attributes = Record<string, string | number | boolean | undefined>
export interface ReceivedSpan {
  name: string
  traceId: string
  spanId: string
  parentSpanId: string | undefined
  /** 2 is an error. */
  status: number
  ms: number
  attributes: Attributes
}
export interface ReceivedPoint {
  metric: string
  attributes: Attributes
  /** Number of measurements of a histogram. */
  count: number | undefined
  value: number | undefined
}

const attributes = (list: Attribute[] = []): Attributes =>
  Object.fromEntries(
    list.map(({ key, value: v }) => [
      key,
      v.stringValue ?? v.boolValue ?? v.doubleValue ?? (v.intValue === undefined ? undefined : Number(v.intValue)),
    ]),
  )

/** A small OTLP receiver over HTTP that keeps everything it gets, word for word. */
export class Collector {
  readonly requests: { path: string; headers: IncomingHttpHeaders; body: string }[] = []
  connections = 0
  /** Never answers while true, like a collector that hangs. */
  silent = false
  status = 200
  readonly #server: Server

  constructor() {
    this.#server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        this.requests.push({
          path: request.url ?? '',
          headers: request.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
        if (this.silent) return
        response.writeHead(this.status, { 'content-type': 'application/json' }).end('{}')
      })
    })
    this.#server.on('connection', () => {
      this.connections += 1
    })
  }

  async start(port = 0): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(port, '127.0.0.1', resolve))
    return this
  }

  get port(): number {
    return (this.#server.address() as AddressInfo).port
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections()
    await new Promise((resolve) => this.#server.close(resolve))
  }

  spans(): ReceivedSpan[] {
    return this.requests
      .filter(({ path }) => path === '/v1/traces')
      .flatMap(({ body }) => (JSON.parse(body) as TraceRequest).resourceSpans)
      .flatMap(({ scopeSpans }) => scopeSpans)
      .flatMap((scope) => scope.spans)
      .map((span) => ({
        name: span.name,
        traceId: span.traceId,
        spanId: span.spanId,
        parentSpanId: span.parentSpanId || undefined,
        status: span.status?.code ?? 0,
        ms: Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e6,
        attributes: attributes(span.attributes),
      }))
  }

  /** Data points of the latest report. */
  points(): ReceivedPoint[] {
    const last = this.requests.findLast(({ path }) => path === '/v1/metrics')
    if (!last) return []
    return (JSON.parse(last.body) as MetricRequest).resourceMetrics
      .flatMap(({ scopeMetrics }) => scopeMetrics)
      .flatMap(({ metrics }) => metrics)
      .flatMap(({ name, histogram, sum }) =>
        ((histogram ?? sum)?.dataPoints ?? []).map((point) => ({
          metric: name,
          attributes: attributes(point.attributes),
          count: point.count === undefined ? undefined : Number(point.count),
          value: point.asInt === undefined ? point.asDouble : Number(point.asInt),
        })),
      )
  }
}
