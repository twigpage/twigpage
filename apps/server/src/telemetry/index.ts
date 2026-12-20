import type { LogEvent } from 'kysely'
import type { Logger } from 'pino'
import type { Config } from '../config.ts'
import type { Api } from '../core/routes.ts'

/**
 * Optional traces and metrics for an OpenTelemetry collector. Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set: then
 * nothing of OpenTelemetry's SDK is loaded (see `createTelemetry`), and a step is only a function call.
 *
 * The bundle has no separate modules that could be patched at run time, so the few central places call this interface
 * themselves. It takes only what may leave the server: fixed names, ids, sizes, counts and codes. Titles, content,
 * search words, names, addresses and error messages have no place in these types, and it has to stay that way.
 */
export interface Telemetry {
  /** Runs `run` as a step of the current trace and measures how long it takes. */
  step<T>(step: Step, run: (note: Note) => Promise<T>): Promise<T>
  /** Reports a number that goes up and down, read whenever metrics are sent. */
  gauge(name: Gauge, read: () => number): void
  /** Traces and measures the requests of a server. Call before any other hook is added. */
  attach(http: Api): void
  /** Receives every statement of Kysely. Missing when telemetry is off, so that Kysely does not even measure. */
  query?: (event: LogEvent) => void
  /** Fields for log lines: the ids of the current trace, if there is one. */
  logFields(): Record<string, string>
  /** Sends what is left, for a short time at most. */
  stop(): Promise<void>
}

export type StepKind =
  | 'job'
  | 'document.load'
  | 'document.save'
  | 'worker.task'
  | 'webhook.send'
  | 'publish.run'
  | 'publish.part'
  | 'mcp.tool'

export type Gauge =
  'documents' | 'connections' | 'worker.busy' | 'worker.waiting' | 'db.used' | 'db.idle' | 'db.waiting'

export interface Step {
  kind: StepKind
  /** One of a few names from the code (a job, a tool), never something people wrote: it becomes part of the metric. */
  name?: string
  details?: Details
  /** Starts a trace of its own, whatever caused it. */
  root?: boolean
}

/** What a trace may say about a step besides its name and duration. */
export interface Details {
  pageId?: string
  siteId?: string
  bytes?: number
  /** Time in a queue before the work began. */
  waitedMs?: number
  /** Status of an HTTP answer. */
  status?: number
  pages?: number
  uploaded?: number
  deleted?: number
  /** The step failed although it threw nothing: a code, never a message. */
  failed?: string
}
export type Note = (details: Details) => void

const ignore: Note = () => {}

export const telemetryOff: Telemetry = {
  step: (_step, run) => run(ignore),
  gauge() {},
  attach() {},
  logFields: () => ({}),
  stop: async () => {},
}

export async function createTelemetry(config: Config, log: Logger, version: string): Promise<Telemetry> {
  if (!config.OTEL_EXPORTER_OTLP_ENDPOINT) return telemetryOff
  // Only here, so that the packages are loaded (in the bundle: run) only when they are needed.
  const { startTelemetry } = await import('./otel.ts')
  return startTelemetry(config, log, version)
}
