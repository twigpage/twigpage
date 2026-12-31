import type { Readable } from 'node:stream'

export interface StoredObject {
  key: string
  /** When it was written. For a file that was uploaded in parts this can be the start of the upload. */
  modified: Date
}

/** Where file contents live. Knows nothing about pages or permissions. */
export interface ObjectStorage {
  prepare(): Promise<void>
  put(key: string, body: Readable | Buffer, options: { mime: string }): Promise<void>
  /** Throws if the object does not exist. `range` as in the HTTP header, for video. */
  get(key: string, range?: { start: number; end?: number }): Promise<Readable>
  delete(keys: readonly string[]): Promise<void>
  /**
   * All objects whose key starts with `prefix`, in portions of at most `size` (and at most 1,000). Uploads that have not
   * finished are not among them.
   */
  list(prefix: string, size?: number): AsyncIterable<StoredObject[]>
}
