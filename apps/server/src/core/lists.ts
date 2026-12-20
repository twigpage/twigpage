/** Rows per statement when many are written at once: large enough to save round trips, small enough to stay cheap. */
const BATCH = 500

/** The list in parts of at most `size` items. */
export function* chunks<T>(list: readonly T[], size = BATCH): Generator<readonly T[]> {
  for (let i = 0; i < list.length; i += size) yield list.slice(i, i + size)
}

/**
 * Collects what comes in the same moment and hands it over together. A transaction can announce thousands of changes at
 * once; a query for each of them would keep everybody else waiting for a connection. Returns a promise for the first
 * item of each round, so that a failure is reported once.
 */
export function together<T>(run: (items: T[]) => Promise<void>): (item: T) => Promise<void> {
  let waiting: T[] | null = null
  return async (item) => {
    if (waiting) {
      waiting.push(item)
      return
    }
    const items = [item]
    waiting = items
    // Listeners are called one after the other without a pause, so all of them have been here after this.
    await Promise.resolve()
    waiting = null
    await run(items)
  }
}
