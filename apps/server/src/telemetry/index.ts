import type { Logger } from 'pino'
import type { Config } from '../config.ts'
import { type Telemetry, telemetryOff } from '../core/telemetry.ts'

/** Starts what `core/telemetry.ts` describes: nothing unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set. */
export async function createTelemetry(config: Config, log: Logger, version: string): Promise<Telemetry> {
  if (!config.OTEL_EXPORTER_OTLP_ENDPOINT) return telemetryOff
  // Only here, so that the packages are loaded (in the bundle: run) only when they are needed.
  const { startTelemetry } = await import('./otel.ts')
  return startTelemetry(config, log, version)
}
