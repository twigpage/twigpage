import type { Tab } from './browser.ts'
import type { Ledger, Mark } from './ledger.ts'
import type { Monitor } from './monitor.ts'
import type { Records } from './records.ts'
import type { World } from './world.ts'

/** Shared by all actors of a run. */
export interface Run {
  world: World
  ledger: Ledger
  records: Records
  monitor: Monitor
  seed: number
  stopping: boolean
  /** Time of the restore on the page `restored`, once it has started. */
  restore: { startedAt: number; endedAt: number | null; versionId: string; savedAt: number } | null
  /** Access of one person to the page `guarded`: when the withdrawal was sent, and when it was answered. */
  withdrawal: { sentAt: number; answeredAt: number | null } | null
  /** A page with a page below it that an administrator deleted for good. */
  purged: { pageIds: string[]; marks: Mark[] } | null
  /** Time in which the app process did not exist. Nothing can have been saved then. */
  down: { from: number; to: number } | null
  /** What was typed shortly before the kill, for the report: how long "Saved" had been shown when it came. */
  probes: KillProbe[]
}

export interface KillProbe {
  mark: string
  /** Null: the label did not say "Saved" before the kill. */
  savedBeforeKillMs: number | null
  tabClosed: boolean
}

/** Everybody who does something from the start to the end of a run. */
export interface Actor {
  name: string
  work(): Promise<void>
  /** Tabs that stay open at the end, to compare their content. */
  openTabs(): { tab: Tab; pageId: string }[]
}

/**
 * Marks of a page that must be in what somebody has just read: confirmed before the request, removed by nobody. On the
 * restored page, everything older than the restore is judged at the end instead.
 */
export function mustBeThere(run: Run, pageId: string, before: number): Mark[] {
  const restore = pageId === run.world.pages.restored ? run.restore : null
  if (restore && restore.endedAt === null) return []
  return run.ledger
    .standing(pageId)
    .filter((mark) => mark.confirmedAt! < before && (!restore || mark.at > restore.endedAt!))
}
