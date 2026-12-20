import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FinalPage } from './checks-content.ts'
import { config } from './config.ts'
import type { MemorySample } from './memory.ts'
import type { Receiver } from './receiver.ts'
import type { Results } from './results.ts'
import type { Run } from './rules.ts'
import type { KillRound } from './saved.ts'

/**
 * Writes `report.json` for programs, `report.md` for people, and what helps to find the cause of a problem:
 * every written text, every event, and the final content.
 */

const row = (cells: (string | number | null)[]) => `| ${cells.map((cell) => cell ?? '-').join(' | ')} |`
const table = (head: string[], rows: (string | number | null)[][]) =>
  [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n')

/** What became of the words typed around the kill: the answer to "can a saved text get lost?". */
function probes(run: Run, finalText: string) {
  return run.probes.map((probe) => ({ ...probe, there: finalText.includes(probe.mark) }))
}

export async function writeReport(
  run: Run,
  results: Results,
  more: { memory: MemorySample[]; receiver: Receiver | null; pages: FinalPage[]; kills: KillRound[] },
): Promise<string> {
  const { monitor, ledger, records } = run
  const marks = [...ledger.marks.values()]
  const latency = Object.fromEntries([...monitor.latency].sort().map(([name, series]) => [name, series.summary()]))
  const counts = Object.fromEntries([...monitor.counts].sort())
  const written = {
    byAgents: marks.filter((mark) => mark.channel === 'agent' && mark.state === 'confirmed').length,
    byPeople: marks.filter((mark) => mark.channel === 'browser' && mark.state === 'confirmed').length,
    byPrograms: marks.filter((mark) => mark.channel === 'rest' && mark.state === 'confirmed').length,
    // Titles are checked with the tree, where the last one counts; their marks have no state of their own.
    unclear: marks.filter((mark) => mark.pageId !== 'title' && (mark.state === 'unknown' || mark.state === 'sending'))
      .length,
    refusedOrUndone: marks.filter((mark) => mark.state === 'refused').length,
    removedOnPurpose: marks.filter((mark) => mark.removals.length > 0).length,
  }
  const kill = probes(run, more.pages.map((page) => page.text).join('\n'))
  const report = {
    ok: results.ok,
    startedAt: new Date(monitor.startedAt).toISOString(),
    durationSeconds: config.durationMs / 1000,
    seed: config.seed,
    agents: config.agents,
    written,
    checks: results.checks,
    latency,
    counts,
    faults: monitor.faults,
    aroundTheKill: kill,
    killsAfterSaved: more.kills,
    restore: run.restore,
    withdrawal: run.withdrawal,
    violations: records.violations,
    failures: monitor.failures,
    browserErrors: monitor.browserErrors,
    refusals: records.refusals.length,
    memory: more.memory,
    deliveries: more.receiver?.deliveries.size ?? null,
    notes: monitor.notes,
  }
  await mkdir(config.out, { recursive: true })
  await writeFile(join(config.out, 'report.json'), JSON.stringify(report, null, 1))
  await writeFile(
    join(config.out, 'ledger.json'),
    JSON.stringify({
      marks,
      comments: records.comments,
      pages: [...records.pages.values()],
      properties: [...records.properties],
      agentBlocks: [...records.agentBlocks],
    }),
  )

  await writeFile(
    join(config.out, 'events.jsonl'),
    records.events.map((event) => `${JSON.stringify(event)}\n`).join(''),
  )
  await writeFile(join(config.out, 'pages.json'), JSON.stringify(more.pages, null, 1))

  const times = (names: RegExp) =>
    Object.entries(latency)
      .filter(([name]) => names.test(name))
      .map(([name, value]) => [name, value.count, value.p50, value.p95, value.p99, value.max])
  const text = [
    `# Soak test: ${results.ok ? 'passed' : 'FAILED'}`,
    `${config.durationMs / 1000} seconds, seed ${config.seed}, ${config.agents} agents, started ${report.startedAt}.`,
    `Confirmed texts: ${written.byAgents} by agents, ${written.byPeople} by people, ${written.byPrograms} by programs; ${written.removedOnPurpose} removed on purpose, ${written.refusedOrUndone} refused or undone, ${written.unclear} without an answer.`,
    '## Checks',
    table(
      ['Check', 'Result', 'Compared'],
      results.checks.map((check) => [check.name, check.ok ? 'ok' : `${check.problems.length} problems`, check.detail]),
    ),
    ...results.checks
      .filter((check) => !check.ok)
      .map(
        (check) =>
          `### ${check.name}\n\n${check.problems
            .slice(0, 20)
            .map((problem) => `- ${problem.replace(/\n/g, ' ')}`)
            .join('\n')}`,
      ),
    '## Kills right after "Saved"',
    table(
      ['When', 'Kill sent after ms', 'App gone after ms', 'Promises', 'Broken'],
      more.kills.map((round) => [round.what, round.signalMs, round.goneMs, round.promised, round.broken.length]),
    ),
    '## Texts typed around the kill in the middle of the run',
    table(
      ['Text', '"Saved" shown before the kill', 'Tab', 'There at the end'],
      kill.map((probe) => [
        probe.mark,
        probe.savedBeforeKillMs === null ? 'no' : `${probe.savedBeforeKillMs} ms`,
        probe.tabClosed ? 'closed' : 'open',
        probe.there ? 'yes' : 'NO',
      ]),
    ),
    '## Times in ms',
    table(
      ['What', 'Count', 'p50', 'p95', 'p99', 'Max'],
      [...times(/person|agent/), ...times(/^mcp/), ...times(/^api (PATCH|POST)/)],
    ),
    '## Faults',
    table(
      ['Fault', 'Second', 'Lasted ms'],
      monitor.faults.map((fault) => [
        fault.name,
        Math.round((fault.start - monitor.startedWorkAt) / 1000),
        fault.end && fault.end - fault.start,
      ]),
    ),
  ].join('\n\n')
  await writeFile(join(config.out, 'report.md'), `${text}\n`)
  return config.out
}
