import type { ProblemSummary } from './problems.ts'
import type { CheckpointStore, ImportCounts, ImportTarget, ProgressUpdate } from './target.ts'

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

export interface SourceRunOptions {
  token: string
  target: ImportTarget
  checkpoints: CheckpointStore
  /** Ids or addresses in the source; empty: everything the token can read. */
  roots: readonly string[]
  /** Every request goes through this function, so that the caller decides which addresses may be reached. */
  fetch: FetchLike
  /** Replaces the address of the source's API, for tests. */
  apiUrl?: string
  maxFileBytes?: number
  requestsPerSecond?: number
  signal?: AbortSignal
  onProgress?: (update: ProgressUpdate) => void | Promise<void>
}

export interface SourceResult {
  counts: ImportCounts
  problems: ProblemSummary[]
}

/** What every importer in `src/<product>/index.ts` exports as `importer`. */
export interface SourceImporter {
  /** Display name of the source product. */
  name: string
  /** Default address of the API. */
  apiUrl: string
  /** Checks a root entry before a run starts. */
  validRoot(root: string): boolean
  run(options: SourceRunOptions): Promise<SourceResult>
}
