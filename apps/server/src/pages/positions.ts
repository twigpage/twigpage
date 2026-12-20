import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing'
import { sql } from 'kysely'
import { badRequest } from '../core/errors.ts'
import type { Db } from '../db/index.ts'

/** Where a page goes among its siblings. `after: null` = first; nothing = last. */
export interface Placement {
  after?: string | null | undefined
  before?: string | null | undefined
}

/** The siblings of a page: same space, same parent (null = top level of the space). */
export interface SiblingScope {
  spaceId: string
  parentId: string | null
}

interface Sibling {
  id: string
  position: string
}

/** Pages in the trash keep their position but take no part in ordering, so that restoring them cannot block a key. */
const siblings = (db: Db, scope: SiblingScope, exclude: string | null) => {
  let query = db
    .selectFrom('pages')
    .select(['id', 'position'])
    .where('space_id', '=', scope.spaceId)
    .where('deleted_at', 'is', null)
  query = scope.parentId === null ? query.where('parent_id', 'is', null) : query.where('parent_id', '=', scope.parentId)
  if (exclude) query = query.where('id', '<>', exclude)
  return query
}

async function anchor(db: Db, scope: SiblingScope, id: string, exclude: string | null): Promise<Sibling> {
  const row = await siblings(db, scope, exclude).where('id', '=', id).executeTakeFirst()
  if (!row) throw badRequest('The page to place it next to is not a sibling.')
  return row
}

/** Neighbour of the anchor in the order (position, id), which is also the order of the tree. */
async function neighbour(
  db: Db,
  scope: SiblingScope,
  of: Sibling,
  direction: 'next' | 'previous',
  exclude: string | null,
): Promise<string | null> {
  const row = await siblings(db, scope, exclude)
    .where(
      direction === 'next'
        ? sql<boolean>`(position, id) > (${of.position}, ${of.id}::uuid)`
        : sql<boolean>`(position, id) < (${of.position}, ${of.id}::uuid)`,
    )
    .orderBy('position', direction === 'next' ? 'asc' : 'desc')
    .orderBy('id', direction === 'next' ? 'asc' : 'desc')
    .limit(1)
    .executeTakeFirst()
  return row?.position ?? null
}

async function bounds(
  db: Db,
  scope: SiblingScope,
  placement: Placement,
  exclude: string | null,
): Promise<[string | null, string | null]> {
  if (placement.after !== undefined) {
    if (placement.after === null) {
      const first = await siblings(db, scope, exclude).orderBy('position').orderBy('id').limit(1).executeTakeFirst()
      return [null, first?.position ?? null]
    }
    const after = await anchor(db, scope, placement.after, exclude)
    return [after.position, await neighbour(db, scope, after, 'next', exclude)]
  }
  if (placement.before) {
    const before = await anchor(db, scope, placement.before, exclude)
    return [await neighbour(db, scope, before, 'previous', exclude), before.position]
  }
  const last = await siblings(db, scope, exclude)
    .orderBy('position', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()
  return [last?.position ?? null, null]
}

/**
 * Gives all siblings new, evenly spread keys in their current order. Needed when two keys are equal (imports, or data
 * from before the tree lock) or not valid fractional keys, because then no key fits between them.
 */
export async function repairPositions(db: Db, scope: SiblingScope, exclude: string | null = null): Promise<void> {
  const rows = await siblings(db, scope, exclude).orderBy('position').orderBy('id').execute()
  if (rows.length === 0) return
  const keys = generateNKeysBetween(null, null, rows.length)
  await setPositions(
    db,
    rows.map((row) => row.id),
    keys,
  )
}

/** Gives each page the key at the same place in the list. */
export async function setPositions(db: Db, pageIds: readonly string[], keys: readonly string[]): Promise<void> {
  await sql`update pages set position = v.position
    from unnest(${pageIds as string[]}::uuid[], ${keys as string[]}::text[]) as v(id, position)
    where pages.id = v.id`.execute(db)
}

/** Like `positionsFor`, for one page. `exclude` is the page itself when it moves within the same parent. */
export async function positionFor(
  db: Db,
  scope: SiblingScope,
  placement: Placement,
  exclude: string | null = null,
): Promise<string> {
  const [key] = await positionsFor(db, scope, placement, 1, exclude)
  return key!
}

/**
 * Keys for `count` pages that go to `placement` among the siblings in `scope`, one after the other. Callers hold the
 * tree lock, so two inserts at the same place see each other's keys.
 */
export async function positionsFor(
  db: Db,
  scope: SiblingScope,
  placement: Placement,
  count: number,
  exclude: string | null = null,
): Promise<string[]> {
  for (let attempt = 0; ; attempt++) {
    const [low, high] = await bounds(db, scope, placement, exclude)
    try {
      if (low !== null && high !== null && low >= high) throw new Error('Equal or unordered keys')
      return generateNKeysBetween(low, high, count)
    } catch (error) {
      if (attempt > 0) throw error
      await repairPositions(db, scope, exclude)
    }
  }
}

/** A key after all others, for lists without a tree (spaces, favorites). Tolerates keys that are not fractional. */
export function keyAfter(last: string | null): string {
  try {
    return generateKeyBetween(last, null)
  } catch {
    return `${last}~`
  }
}
