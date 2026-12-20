import { Series } from './util.ts'

/**
 * What happened during the run: faults and their time windows, failed requests, browser errors, response times. An
 * error is only excused by the fault in whose window it started, and only if that fault can cause it.
 */

export type FaultName = 'kill' | 'database' | 'storage' | 'offline'

export interface Fault {
  name: FaultName
  start: number
  /** When the installation answered as ready again (or the network was back). Null while the fault lasts. */
  end: number | null
  /** Only these actors are affected. Empty: everybody. */
  who: string[]
}

export interface Failure {
  at: number
  who: string
  what: string
  status: number
  detail: string
  excusedBy: FaultName | null
}

/** After a service is back, requests that waited or reconnect may still fail for this long. */
const GRACE_MS = 5000

export class Monitor {
  readonly startedAt = Date.now()
  /** When everything was set up and people and agents began. */
  startedWorkAt = 0
  readonly faults: Fault[] = []
  readonly failures: Failure[] = []
  readonly browserErrors: { at: number; who: string; text: string; excusedBy: FaultName | null }[] = []
  readonly latency = new Map<string, Series>()
  readonly notes: { at: number; text: string }[] = []
  readonly counts = new Map<string, number>()

  note(text: string): void {
    const at = Date.now()
    this.notes.push({ at, text })
    console.log(`${((at - this.startedAt) / 1000).toFixed(1).padStart(7)} s  ${text}`)
  }

  count(key: string, by = 1): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + by)
  }

  time(key: string, ms: number): void {
    const series = this.latency.get(key) ?? new Series()
    this.latency.set(key, series)
    series.add(ms)
  }

  begin(name: FaultName, who: string[] = []): Fault {
    const fault: Fault = { name, start: Date.now(), end: null, who }
    this.faults.push(fault)
    return fault
  }

  /** The fault that covers any moment between `from` and `to` for this actor. */
  faultDuring(from: number, to: number, who: string): Fault | null {
    return (
      this.faults.find(
        (fault) =>
          to >= fault.start &&
          (fault.end === null || from <= fault.end + GRACE_MS) &&
          (fault.who.length === 0 || fault.who.includes(who)),
      ) ?? null
    )
  }

  failure(entry: { from: number; who: string; what: string; status: number; detail: string }): void {
    const fault = this.faultDuring(entry.from, Date.now(), entry.who)
    this.failures.push({
      at: entry.from,
      who: entry.who,
      what: entry.what,
      status: entry.status,
      detail: entry.detail.slice(0, 300),
      excusedBy: fault?.name ?? null,
    })
  }

  browserError(who: string, text: string, excusable: boolean): void {
    const now = Date.now()
    const fault = excusable ? this.faultDuring(now, now, who) : null
    this.browserErrors.push({ at: now, who, text: text.slice(0, 500), excusedBy: fault?.name ?? null })
  }
}
