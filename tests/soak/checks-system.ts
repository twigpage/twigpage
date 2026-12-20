import { command } from './commands.ts'
import { config, short } from './config.ts'
import type { Mark } from './ledger.ts'
import type { MemorySample } from './memory.ts'
import type { Results } from './results.ts'
import type { Run } from './rules.ts'

/** Checks of the installation itself: errors, log, memory. */

export function checkErrors(run: Run, results: Results): void {
  const { failures, browserErrors, faults } = run.monitor
  const bad = failures.filter(
    (failure) => failure.excusedBy === null && (failure.status === 0 || failure.status >= 500),
  )
  results.add(
    'no errors of the server outside the faults',
    `${failures.length - bad.length} failed requests during ${faults.length} faults, ${bad.length} at other times`,
    bad.map(
      (failure) =>
        `${new Date(failure.at).toISOString()} ${failure.who} ${failure.what}: ${failure.status} ${failure.detail}`,
    ),
  )
  const errors = browserErrors.filter((error) => error.excusedBy === null)
  results.add(
    'no errors in the browsers',
    `${browserErrors.length - errors.length} messages about the network during faults, ${errors.length} others`,
    errors.map((error) => `${new Date(error.at).toISOString()} ${error.who} ${error.text}`),
  )
  const { violations } = run.records
  results.add(
    'no rule was broken during the run',
    `${violations.length} violations`,
    violations.map((entry) => `${new Date(entry.at).toISOString()} ${entry.what}: ${entry.detail}`),
  )
}

/** Error lines of the app log that no fault explains. The app writes one JSON object per line. */
export async function checkLog(run: Run, results: Results): Promise<void> {
  if (!config.commands.appLog) return
  const lines = (await command(config.commands.appLog)).split('\n')
  const problems: string[] = []
  let errors = 0
  for (const line of lines) {
    if (!line.startsWith('{')) continue
    let entry: { level?: number | string; time?: number | string; msg?: string; err?: { message?: string } }
    try {
      entry = JSON.parse(line)
    } catch {
      problems.push(`a line that is no JSON: ${line.slice(0, 200)}`)
      continue
    }
    if (!(entry.level === 'error' || entry.level === 'fatal' || Number(entry.level) >= 50)) continue
    const at = typeof entry.time === 'number' ? entry.time : Date.parse(entry.time ?? '')
    if (at < run.monitor.startedAt) continue
    errors++
    if (!run.monitor.faultDuring(at, at, 'app'))
      problems.push(`${new Date(at).toISOString()} ${entry.msg ?? ''} ${entry.err?.message ?? ''}`)
  }
  results.add(
    'no errors in the log of the app outside the faults',
    `${lines.length} lines, ${errors} errors, ${problems.length} unexplained`,
    problems,
  )
}

/** What people and agents write, see the notes in the ledger. */
const KINDS: [Mark['channel'], string][] = [
  ['agent', 'new block'],
  ['agent', 'several operations at once'],
  ['agent', 'block replaced by an agent'],
  ['agent', 'by replace_text'],
  ['agent', "in front of a person's text, by replace"],
  ['agent', 'table cell by an agent'],
  ['agent', 'content of a page'],
  ['agent', 'comment'],
  ['agent', 'reply'],
  ['rest', 'content of a page'],
  ['browser', 'typed'],
  ['browser', 'typed after Enter'],
  ['browser', 'typed, undone, redone'],
  ['browser', 'typed in a table cell'],
  ['browser', 'pasted as plain text'],
  ['browser', 'pasted from a web page'],
  ['browser', 'comment in the browser'],
]

/**
 * A test that does nothing finds nothing. Failures during a fault are excused one by one, so something that never
 * works would go unnoticed without this.
 */
export function checkCoverage(run: Run, results: Results): void {
  const marks = [...run.ledger.marks.values()]
  const problems: string[] = []
  const counts: string[] = []
  for (const [channel, note] of KINDS) {
    const tried = marks.filter((mark) => mark.channel === channel && mark.note === note)
    const done = tried.filter((mark) => mark.state === 'confirmed').length
    counts.push(`${note} ${done}`)
    // A short run does not get round to everything.
    if (done === 0 && (tried.length >= 3 || !short))
      problems.push(`${channel}, ${note}: tried ${tried.length} times, never confirmed`)
  }
  results.add('every kind of work was done', counts.join(', '), problems)
}

/** What people and agents feel, with the limit that applies to it. The server's own times are in the report. */
const TIMES = {
  key: 'person: key until it is on the screen',
  edit: 'mcp edit_page',
  seen: 'agent sent the edit until others see it',
} as const

export function checkTimes(run: Run, results: Results): void {
  const details: string[] = []
  const problems: string[] = []
  for (const [name, series] of Object.entries(TIMES) as [keyof typeof TIMES, string][]) {
    const measured = run.monitor.latency.get(series)?.summary()
    if (!measured?.p95) continue
    const text = `${series}: ${measured.p95} of ${config.limits[name]} ms`
    details.push(text)
    if (measured.p95 > config.limits[name]) problems.push(text)
  }
  results.add('people and agents did not have to wait', `95 % within: ${details.join('; ')}`, problems)
}

const MB = 1024 * 1024
/** After warming up, the memory may grow by this much. A leak that matters is larger after ten minutes of this load. */
const GROWTH = { factor: 1.5, plus: 150 * MB }

/** Compares the process that was there at the end with itself, some time after its start. */
export function checkMemory(run: Run, results: Results, samples: MemorySample[]): void {
  if (samples.length < 4) return
  const restartedAt = run.down?.to ?? 0
  const last = samples.filter((sample) => sample.at > restartedAt)
  const warm = last[Math.floor(last.length / 3)]
  const end = last.at(-1)
  if (!warm || !end) return
  const peak = Math.max(...samples.map((sample) => sample.bytes))
  const mb = (bytes: number) => `${Math.round(bytes / MB)} MB`
  const detail = `${mb(samples[0]!.bytes)} at the start, ${mb(warm.bytes)} after the last start, ${mb(end.bytes)} at the end, at most ${mb(peak)}`
  results.add(
    'memory of the app does not run away',
    detail,
    end.bytes > warm.bytes * GROWTH.factor + GROWTH.plus ? [detail] : [],
  )
}
