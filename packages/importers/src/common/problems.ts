import { cleanDeep } from './text.ts'

/** Something that could not be carried over as it was. Shown in the import report, never with secret values. */
export interface Problem {
  /** Short machine-readable kind, such as `unsupported_block`. */
  kind: string
  /** Local page the problem belongs to, if it exists. */
  pageId: string | null
  /** Address of the object in the source, so that people can look at the original. */
  sourceUrl: string | null
  text: string
}

export interface ProblemSummary {
  kind: string
  count: number
  examples: { pageId: string | null; sourceUrl: string | null; text: string }[]
}

export const MAX_EXAMPLES = 20

/**
 * Counts problems by kind and keeps up to 20 examples each. A run that continues after a stop may meet the same problem
 * again, so every problem counts once per (kind, page, source, text).
 */
export class ProblemLog {
  readonly #summaries = new Map<string, ProblemSummary>()
  readonly #seen = new Set<string>()

  constructor(state?: ProblemLogState) {
    for (const summary of state?.summaries ?? []) this.#summaries.set(summary.kind, structuredClone(summary))
    for (const key of state?.seen ?? []) this.#seen.add(key)
  }

  add(raw: Problem): boolean {
    // Texts come from the source and end up in jsonb.
    const problem = cleanDeep(raw)
    // Unit separators, not NUL: checkpoints are stored as PostgreSQL jsonb, which refuses \u0000.
    const key = `${problem.kind}\u001f${problem.pageId ?? ''}\u001f${problem.sourceUrl ?? ''}\u001f${problem.text}`
    if (this.#seen.has(key)) return false
    this.#seen.add(key)
    let summary = this.#summaries.get(problem.kind)
    if (!summary) {
      summary = { kind: problem.kind, count: 0, examples: [] }
      this.#summaries.set(problem.kind, summary)
    }
    summary.count++
    if (summary.examples.length < MAX_EXAMPLES)
      summary.examples.push({ pageId: problem.pageId, sourceUrl: problem.sourceUrl, text: problem.text.slice(0, 500) })
    return true
  }

  summaries(): ProblemSummary[] {
    return [...this.#summaries.values()].sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind))
  }

  count(kind?: string): number {
    if (kind) return this.#summaries.get(kind)?.count ?? 0
    let total = 0
    for (const summary of this.#summaries.values()) total += summary.count
    return total
  }

  state(): ProblemLogState {
    return { summaries: this.summaries(), seen: [...this.#seen] }
  }
}

export interface ProblemLogState {
  summaries: ProblemSummary[]
  seen: string[]
}
