/** A second click of a double click comes within this time, also when the first one is answered by then. */
const DOUBLE_CLICK_MS = 500

const busy = new Set<string>()

/**
 * The guard of every action that creates or deletes something: while it runs, and for the moment of a double click, the
 * same action is not started again. `key` names the action together with what it is done to. Undefined means that this
 * call did nothing.
 */
export async function once<T>(key: string, run: () => Promise<T>): Promise<T | undefined> {
  if (busy.has(key)) return undefined
  busy.add(key)
  const doubleClick = new Promise((resolve) => setTimeout(resolve, DOUBLE_CLICK_MS))
  try {
    return await run()
  } finally {
    void doubleClick.then(() => busy.delete(key))
  }
}
