/**
 * Changes that the screen shows already and the server does not have yet. Whatever the server sends meanwhile may be
 * older than they are, so they are put on top of it.
 */
export interface Pending<C> {
  /** Not answered yet, the oldest first. */
  readonly waiting: readonly C[]
  add(change: C): void
  /** The server has answered. `saved` is false if it refused the change. */
  remove(change: C, saved: boolean): void
  /**
   * To be called when something is requested from the server. The function it returns is for the answer: it lists the
   * changes that the answer may not contain, also those that were saved in between.
   */
  requested(): () => readonly C[]
}

/** More than can be saved while one request is under way. */
const REMEMBERED = 100

export function createPending<C>(): Pending<C> {
  const waiting: C[] = []
  const saved: { at: number; change: C }[] = []
  let clock = 0
  return {
    waiting,
    add: (change) => void waiting.push(change),
    remove(change, isSaved) {
      const index = waiting.indexOf(change)
      if (index !== -1) waiting.splice(index, 1)
      if (!isSaved) return
      clock += 1
      saved.push({ at: clock, change })
      if (saved.length > REMEMBERED) saved.shift()
    },
    requested() {
      const start = clock
      return () => [...saved.filter((one) => one.at > start).map((one) => one.change), ...waiting]
    },
  }
}
