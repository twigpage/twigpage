/** A place the site is uploaded to. Paths are relative to the site folder and use `/`. */
export interface UploadTarget {
  /** Content of a file, or null when it does not exist. */
  read(path: string): Promise<Uint8Array | null>
  /** Writes a file, creating missing folders. Overwrites an existing file. */
  write(path: string, content: Uint8Array): Promise<void>
  /** Moves a file over another one, replacing it. */
  rename(from: string, to: string): Promise<void>
  /** Removes a file; a missing file is not an error. */
  remove(path: string): Promise<void>
  /**
   * Removes a folder if it is empty. A folder that holds something, that is missing or that the target does not let
   * go stays, without an error. A target that cannot remove folders leaves this out.
   */
  removeEmptyFolder?(path: string): Promise<void>
  close(): Promise<void>
}

/** Rejects paths that could reach outside the site folder. */
export function checkRelativePath(path: string): string {
  if (
    path === '' ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  )
    throw new Error(`Refused an unsafe path: ${JSON.stringify(path)}`)
  return path
}

/** Runs `task` for every item with at most `limit` running at a time. Stops at the first error. */
export async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  let failed = false
  const worker = async () => {
    while (!failed && next < items.length) {
      const item = items[next++]!
      try {
        await task(item)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
}

/** Rejects when `promise` does not settle in time, so a stalled connection cannot block a run forever. */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
