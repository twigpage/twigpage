import { hashKey } from '@tanstack/react-query'

/** Whether two values have the same content, whatever the order of their keys. */
export const sameValue = (a: unknown, b: unknown): boolean => hashKey([a]) === hashKey([b])

/** Entries with an id are the same entry when the id is the same, all others when they are equal. */
const keyOf = (item: unknown): string =>
  typeof item === 'object' && item !== null && 'id' in item ? String(item.id) : hashKey([item])

const isFields = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Objects of another kind, such as a folder and a server, have no fields in common that could be merged. */
const kindOf = (value: object) => ('kind' in value ? value.kind : undefined)

const byKey = <T>(list: readonly T[], key: (item: T) => string) => new Map(list.map((item) => [key(item), item]))

/**
 * Puts the changes a person made to a list (`before` to `mine`) on top of what it is `now`. What others have added
 * stays, and what they have removed stays away, also if the person has changed it.
 */
export function rebaseList<T>(
  before: readonly T[],
  mine: readonly T[],
  now: readonly T[],
  key: (item: T) => string = keyOf,
): T[] {
  const old = byKey(before, key)
  const own = byKey(mine, key)
  const merged = now
    .filter((item) => own.has(key(item)) || !old.has(key(item)))
    .map((item) => (own.has(key(item)) ? rebaseValue(old.get(key(item)), own.get(key(item)), item) : item)) as T[]
  const present = byKey(merged, key)
  const added = mine.filter((item) => !old.has(key(item)) && !present.has(key(item)))
  const result = [...merged, ...added]
  // A new order counts as a change too: then the entries of others follow after the one they had before them.
  const common = (from: Map<string, T>, other: Map<string, T>) => [...from.keys()].filter((k) => other.has(k))
  if (sameValue(common(own, old), common(old, own))) return result
  const place = [...own.keys()]
  const sorted = result
    .filter((item) => own.has(key(item)))
    .sort((a, b) => place.indexOf(key(a)) - place.indexOf(key(b)))
  for (const [index, item] of result.entries()) {
    if (own.has(key(item))) continue
    const previous = result[index - 1]
    sorted.splice(previous ? sorted.indexOf(previous) + 1 : 0, 0, item)
  }
  return sorted
}

/**
 * Entries a person has added or changed in a list (`before` to `mine`) that are missing in `result`, because somebody
 * else has removed them. `rebaseList` leaves them out, so the person has to be told.
 */
export function lostEntries<T>(
  before: readonly T[],
  mine: readonly T[],
  result: readonly T[],
  key: (item: T) => string = keyOf,
): T[] {
  const [old, left] = [byKey(before, key), byKey(result, key)]
  return mine.filter((item) => !left.has(key(item)) && !sameValue(old.get(key(item)), item))
}

/** The same for an object: fields the person left alone follow the new state, the others are merged one by one. */
export function rebaseFields<T extends object>(before: T, mine: T, now: T): T {
  const result = { ...now }
  for (const name of Object.keys(mine) as (keyof T)[]) {
    const [old, own, current] = [before[name], mine[name], now[name]]
    if (!sameValue(old, own)) result[name] = rebaseValue(old, own, current) as T[keyof T]
  }
  return result
}

/** Two people can have changed different things in the same list or object. Any other value is the person's own. */
function rebaseValue(before: unknown, mine: unknown, now: unknown): unknown {
  if (sameValue(before, mine)) return now
  if (Array.isArray(before) && Array.isArray(mine) && Array.isArray(now)) return rebaseList(before, mine, now)
  if (!isFields(before) || !isFields(mine) || !isFields(now)) return mine
  const sameKind = kindOf(before) === kindOf(mine) && kindOf(now) === kindOf(mine)
  return sameKind ? rebaseFields(before, mine, now) : mine
}

const pick = <T extends object>(from: T, names: (keyof T)[]) =>
  Object.fromEntries(names.map((name) => [name, from[name]])) as Partial<T>

/** What a form sends: only the fields the person changed, since the others may be old by now. */
export const changedFields = <T extends object>(before: T, mine: T): Partial<T> =>
  pick(
    mine,
    (Object.keys(mine) as (keyof T)[]).filter((name) => !sameValue(before[name], mine[name])),
  )

/** The same with the values the change started from, so that the server can refuse it if they are old. */
export function changeFrom<T extends object>(before: T, mine: T): Partial<T> & { before: Partial<T> } {
  const changes = changedFields(before, mine)
  return { ...changes, before: pick(before, Object.keys(changes) as (keyof T)[]) }
}
