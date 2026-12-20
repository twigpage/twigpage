/**
 * Changes of the tree show at once, before the server has them. Lists loaded in the meantime do not know of them yet: a
 * page that is being moved would vanish for a moment. So loading the tree again waits until the own changes are done.
 */
let running = 0
let waiting: (() => void)[] = []

/** Runs the request of a change that the tree shows already. */
export async function ownChange<T>(request: () => Promise<T>): Promise<T> {
  running += 1
  try {
    return await request()
  } finally {
    running -= 1
    if (running === 0) {
      const ready = waiting
      waiting = []
      for (const run of ready) run()
    }
  }
}

/** Runs it now, or as soon as no own change is under way. */
export function afterOwnChanges(run: () => void): void {
  if (running === 0) run()
  else waiting.push(run)
}
