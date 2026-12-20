import { isDeepStrictEqual } from 'node:util'
import { conflict } from './errors.ts'

/** The refusal of a change that started from an old state. `changedSince` names what is different by now. */
export const stale = (changedSince: string[]) =>
  conflict('Somebody else has changed this in the meantime. Read it again and repeat your change.', { changedSince })

/**
 * Refuses a change that would undo what somebody else has changed since the caller read the object. `before` is what
 * the caller saw; only the keys it has are compared. Call it once the current state is locked.
 */
export function refuseStale(before: object | undefined, current: object): void {
  const now = current as Record<string, unknown>
  const changed = Object.entries(before ?? {})
    .filter(([key, value]) => value !== undefined && !isDeepStrictEqual(value, now[key]))
    .map(([key]) => key)
  if (changed.length > 0) throw stale(changed)
}
