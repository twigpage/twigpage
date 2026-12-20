import { ChangeProperties, type PropertyValue, SET_TYPES } from '@twigpage/schema/api'
import { sql } from 'kysely'
import type { z } from 'zod'
import { AppError, badRequest, conflict } from '../core/errors.ts'
import { newIds } from '../core/ids.ts'
import { chunks } from '../core/lists.ts'
import type { Tx } from '../core/transaction.ts'
import type { PageRow } from '../db/index.ts'
import { pageAccess, requirePage, visible } from '../permissions/index.ts'
import { storedLinks } from './links.ts'
import { holdSchema } from './locks.ts'
import { inverseOf, isReadOnly, type Prop, type Schema, type Storage, storageOf } from './model.ts'
import { applySetChange, MAX_TITLE, normalize, sameValue } from './values.ts'

type Change = z.infer<typeof ChangeProperties>

export interface LogEntry {
  pageId: string
  field: string
  fieldName: string
  oldValue: unknown
  newValue: unknown
}

export async function writeLog(tx: Tx, entries: readonly LogEntry[]): Promise<void> {
  const json = (value: unknown) => (value == null ? null : JSON.stringify(value))
  // The time of writing, not of the transaction's start: simultaneous writers wait for each other's row lock, and the
  // log must show them in the order they really changed the value.
  for (const part of chunks(entries, 1000))
    await sql`
      insert into property_log (id, page_id, database_id, field, field_name, actor_id, agent, at, old_value, new_value)
      select e.id, e.page_id, case when e.field <> 'title' then p.database_id end, e.field, e.field_name,
        ${tx.actor.userId}::uuid, ${tx.actor.agent}::boolean, clock_timestamp(), e.old_value::jsonb, e.new_value::jsonb
      from unnest(${newIds(part.length)}::uuid[], ${part.map((entry) => entry.pageId)}::uuid[],
        ${part.map((entry) => entry.field)}::text[], ${part.map((entry) => entry.fieldName)}::text[],
        ${part.map((entry) => json(entry.oldValue))}::text[], ${part.map((entry) => json(entry.newValue))}::text[])
        as e(id, page_id, field, field_name, old_value, new_value) join pages p on p.id = e.page_id`.execute(tx.db)
}

/** Serialises changes of one relation where a link can replace or forbid another one (single, sub-items). */
export async function lockRelation(tx: Tx, storage: Storage): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`twigpage.relation:${storage.databaseId}:${storage.propertyId}`}, 0))`.execute(
    tx.db,
  )
}

/** The fields that changes name, the title included. */
export const namedFields = (changes: readonly { change?: Partial<Change> | undefined }[]): string[] => [
  ...new Set(
    changes.flatMap(({ change }) => [change?.set, change?.add, change?.remove].flatMap((o) => Object.keys(o ?? {}))),
  ),
]

/**
 * Takes all locks that changing values of these fields needs, except those of the rows, and returns the schema. For
 * several changes in one transaction, call it once with the fields of all of them.
 */
export async function holdForChange(tx: Tx, databaseId: string, fields: readonly string[]): Promise<Schema> {
  const schema = await holdSchema(tx, databaseId, fields)
  const storages = fields.flatMap((field) => {
    const prop = schema.all.get(field)
    return prop && needsLock(schema, prop) ? [storageOf(prop, inverseOf(schema, prop))] : []
  })
  const key = ({ databaseId, propertyId }: Storage) => `${databaseId}${propertyId}`
  for (const storage of storages.sort((a, b) => key(a).localeCompare(key(b)))) await lockRelation(tx, storage)
  return schema
}

function parseChange(input: unknown): Change {
  const parsed = ChangeProperties.safeParse(input)
  if (!parsed.success) throw badRequest('The change is not valid.', parsed.error.issues)
  return parsed.data
}

interface Planned {
  prop: Prop
  set?: PropertyValue
  add?: string[]
  remove?: string[]
}

/** Finds the properties that a change names. */
function planner(schema: Schema): (id: string) => Prop {
  const props = new Map(schema.props.map((prop) => [prop.id, prop]))
  return (id) => {
    const found = props.get(id)
    if (!found) throw badRequest(`Unknown property ${id}.`, { property: id })
    if (isReadOnly(found.def.type))
      throw badRequest(`${found.name} is computed and cannot be changed.`, { property: id })
    return found
  }
}

/** Checks which properties a change names, before anything is locked or read. */
function plan(prop: (id: string) => Prop, change: Change): { title?: string; items: Planned[] } {
  const items = new Map<string, Planned>()
  let title: string | undefined
  for (const [id, value] of Object.entries(change.set)) {
    if (id === 'title') {
      if (typeof value !== 'string') throw badRequest('The title must be text.')
      if (value.length > MAX_TITLE) throw badRequest(`The title has at most ${MAX_TITLE} characters.`)
      title = value
      continue
    }
    items.set(id, { prop: prop(id), set: value })
  }
  for (const [kind, entries] of [
    ['add', change.add],
    ['remove', change.remove],
  ] as const) {
    for (const [id, ids] of Object.entries(entries)) {
      const found = prop(id)
      if (!SET_TYPES.includes(found.def.type)) throw badRequest(`${found.name} takes no "${kind}".`, { property: id })
      const item = items.get(id) ?? { prop: found }
      if ('set' in item) throw badRequest(`${found.name} is both set and changed.`, { property: id })
      item[kind] = ids
      items.set(id, item)
    }
  }
  return { ...(title === undefined ? {} : { title }), items: [...items.values()] }
}

export interface ChangeResult {
  databaseId: string
  fields: string[]
}

/**
 * Changes property values of one row. `set` is last write wins per property; `add` and `remove` change lists, so that
 * two people adding values at the same time both keep theirs. The row is locked, every value is written per key, and
 * every change is logged with old and new value.
 */
export async function changeRow(
  tx: Tx,
  pageId: string,
  input: unknown,
  schemas: ReadonlyMap<string, Schema> = new Map(),
): Promise<ChangeResult> {
  // First of all: to hear what is wrong with the change would tell that a hidden row exists.
  const { page } = await requirePage(tx.db, tx.actor, pageId, 'view')
  const change = parseChange(input)
  const databaseId = page.database_id
  if (!databaseId) {
    await requirePage(tx.db, tx.actor, pageId, 'edit')
    throw badRequest('This page is not a row of a database.')
  }
  try {
    // The id as it is stored: clients may write it in capital letters.
    const fields = await applyChanges(tx, databaseId, [{ pageId: page.id, change }], schemas)
    return { databaseId, fields: fields.get(page.id)! }
  } catch (error) {
    throw await withoutSchema(tx, databaseId, error)
  }
}

/**
 * Somebody may have the right to edit one row and not see its database. The names of its properties and options are
 * part of the database, so for them an error only has the id they gave.
 */
async function withoutSchema(tx: Tx, databaseId: string, error: unknown): Promise<unknown> {
  if (!(error instanceof AppError) || error.code !== 'bad_request') return error
  const { property } = (error.details ?? {}) as { property?: string }
  if (!property || (await pageAccess(tx.db, tx.actor, databaseId))) return error
  return badRequest(`Property ${property} does not exist or does not take this value.`, { property })
}

/** A row while it is being changed. */
interface Changing {
  pageId: string
  title?: string
  items: Planned[]
  patch: Record<string, unknown>
  cleared: string[]
  /** What changed, for the event. */
  fields: string[]
}

/** `changeRow` for many different rows of one database, in their order. */
export async function changeRows(
  tx: Tx,
  databaseId: string,
  rows: readonly { pageId: string; change: unknown }[],
): Promise<void> {
  if (rows.length === 0) return
  await applyChanges(
    tx,
    databaseId,
    rows.map(({ pageId, change }) => ({ pageId, change: parseChange(change) })),
  )
}

/**
 * Changes rows of one database with a few statements for all of them. Every page gets one log entry per property and
 * one event: what it had before and what it has after all changes. An entry per link would fill the log with ever
 * longer lists when a thousand rows link to the same page. Returns the changed properties of each row.
 */
async function applyChanges(
  tx: Tx,
  databaseId: string,
  changes: readonly { pageId: string; change: Change }[],
  schemas: ReadonlyMap<string, Schema> = new Map(),
): Promise<Map<string, string[]>> {
  const schema = schemas.get(databaseId) ?? (await holdForChange(tx, databaseId, namedFields(changes)))
  const find = planner(schema)
  const rows = changes.map(
    ({ pageId, change }): Changing => ({ pageId, ...plan(find, change), patch: {}, cleared: [], fields: [] }),
  )

  const relations = new Map<Prop, { storage: Storage; changes: LinkChange[] }>()
  for (const { pageId, items } of rows)
    for (const item of items) {
      if (item.prop.def.type !== 'relation') continue
      const relation = relations.get(item.prop) ?? {
        storage: storageOf(item.prop, inverseOf(schema, item.prop)),
        changes: [],
      }
      relation.changes.push({ pageId, item })
      relations.set(item.prop, relation)
    }
  const current = await lockRows(tx, databaseId, rows)

  const log: LogEntry[] = []
  const values = rows.map((row) => ({ row, values: newValues(row, current.get(row.pageId)!.properties) }))
  await checkReferences(tx, values)
  for (const { row, values: next } of values) {
    const old = current.get(row.pageId)!
    for (const [prop, value] of next) {
      const before = old.properties[prop.id] ?? null
      if (sameValue(before, value)) continue
      if (value === null) row.cleared.push(prop.id)
      else row.patch[prop.id] = value
      row.fields.push(prop.id)
      log.push({ pageId: row.pageId, field: prop.id, fieldName: prop.name, oldValue: before, newValue: value })
    }
    if (row.title !== undefined && row.title !== old.title) {
      row.fields.push('title')
      log.push({
        pageId: row.pageId,
        field: 'title',
        fieldName: 'Title',
        oldValue: old.title,
        newValue: row.title,
      })
    }
  }

  const others = new Map<string, { databaseId: string; fields: Set<string> }>()
  const fieldsOf = new Map(rows.map((row) => [row.pageId, row.fields]))
  for (const [prop, { storage, changes: links }] of relations)
    await changeLinks(tx, schema, prop, storage, links, log, fieldsOf, others)

  const changed = rows.filter((row) => row.fields.length > 0)
  if (changed.length === 0) return fieldsOf
  for (const part of chunks(changed))
    await sql`
      update pages set
        properties = (pages.properties - array(select jsonb_array_elements_text(c.cleared::jsonb))) || c.patch::jsonb,
        title = coalesce(c.title, pages.title), updated_at = now(), updated_by = ${tx.actor.userId}::uuid,
        updated_by_agent = ${tx.actor.agent}::boolean
      from unnest(${part.map((row) => row.pageId)}::uuid[], ${part.map((row) => row.title ?? null)}::text[],
        ${part.map((row) => JSON.stringify(row.cleared))}::text[],
        ${part.map((row) => JSON.stringify(row.patch))}::text[]) as c(id, title, cleared, patch)
      where pages.id = c.id`.execute(tx.db)
  await writeLog(tx, log)
  await tx.emitMany(
    'properties.changed',
    changed.map(({ pageId, fields }) => ({ pageId, databaseId, fields })),
  )
  await tx.emitMany(
    'page.updated',
    changed
      .filter((row) => row.fields.includes('title'))
      .map(({ pageId }) => {
        const { space_id, parent_id } = current.get(pageId)!
        return { pageId, spaceId: space_id, parentId: parent_id, fields: ['title'] }
      }),
  )
  await tx.emitMany(
    'properties.changed',
    [...others].map(([pageId, other]) => ({ pageId, databaseId: other.databaseId, fields: [...other.fields] })),
  )
  return fieldsOf
}

type LockedRow = Pick<PageRow, 'id' | 'title' | 'properties' | 'database_id' | 'space_id' | 'parent_id'>

/** Locks the rows and checks that the actor may change them and that they still belong to the database. */
async function lockRows(tx: Tx, databaseId: string, rows: readonly Changing[]): Promise<Map<string, LockedRow>> {
  const ids = rows.map((row) => row.pageId)
  // NO KEY UPDATE: writers of the same row wait for each other, while links and log entries that point to this row
  // (which take KEY SHARE) do not, so two rows linking each other cannot deadlock.
  const { rows: locked } = await sql<LockedRow>`
    select id, title, properties, database_id, space_id, parent_id from pages where id = any(${ids}::uuid[])
    order by id for no key update`.execute(tx.db)
  const { rows: allowed } = await sql<{ id: string }>`
    select id from pages where id = any(${ids}::uuid[]) and deleted_at is null and ${visible(tx.actor, 'edit')}`.execute(
    tx.db,
  )
  const editable = new Set(allowed.map((row) => row.id))
  const found = new Map(locked.map((row) => [row.id, row]))
  for (const id of ids) {
    // Says what exactly is missing.
    if (!editable.has(id)) await requirePage(tx.db, tx.actor, id, 'edit')
    if (found.get(id)?.database_id !== databaseId) throw conflict('The row was moved meanwhile. Please try again.')
  }
  return found
}

/** The values a change leads to, except links, which are stored elsewhere. */
function newValues({ items }: Changing, current: Record<string, unknown>): Map<Prop, PropertyValue> {
  const values = new Map<Prop, PropertyValue>()
  for (const item of items) {
    if (item.prop.def.type === 'relation') continue
    let next: PropertyValue
    if ('set' in item) next = normalize(item.prop, item.set ?? null)
    else {
      const added = normalize(item.prop, item.add ?? []) as string[] | null
      const list = applySetChange(current[item.prop.id] ?? null, added ?? [], item.remove ?? [])
      next = list.length ? list : null
      if (next && item.prop.def.type === 'person' && item.prop.def.config.single && next.length > 1)
        throw badRequest(`${item.prop.name}: only one person.`, { property: item.prop.id })
    }
    values.set(item.prop, next)
  }
  return values
}

const needsLock = (schema: Schema, prop: Prop): boolean => {
  if (prop.def.type !== 'relation') return false
  const inverse = inverseOf(schema, prop)
  return (
    prop.def.config.single ||
    prop.def.config.role !== null ||
    (inverse?.def.type === 'relation' && inverse.def.config.single)
  )
}

/** The same id in capital and in small letters is one person or file. */
const distinct = (ids: readonly string[]) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length

/** People must exist; files must belong to the row. */
async function checkReferences(
  tx: Tx,
  rows: readonly { row: Changing; values: ReadonlyMap<Prop, PropertyValue> }[],
): Promise<void> {
  const used = (type: 'person' | 'files') =>
    rows.flatMap(({ row, values }) =>
      [...values].flatMap(([prop, value]) =>
        prop.def.type === type && Array.isArray(value) ? [{ prop, pageId: row.pageId, ids: value }] : [],
      ),
    )
  const unique = (list: readonly { ids: string[] }[]) => [...new Set(list.flatMap(({ ids }) => ids))]

  const people = used('person')
  if (people.length > 0) {
    const { rows: found } = await sql<{ id: string }>`
      select id from users where id = any(${unique(people)}::uuid[])`.execute(tx.db)
    const known = new Set(found.map((user) => user.id))
    for (const { prop, ids } of people)
      if (!distinct(ids) || !ids.every((id) => known.has(id.toLowerCase())))
        throw badRequest(`${prop.name}: unknown person.`, { property: prop.id })
  }
  const files = used('files')
  if (files.length > 0) {
    const { rows: found } = await sql<{ id: string; page_id: string | null }>`
      select id, page_id from files where id = any(${unique(files)}::uuid[])`.execute(tx.db)
    const owner = new Map(found.map((file) => [file.id, file.page_id]))
    for (const { prop, pageId, ids } of files)
      if (!distinct(ids) || !ids.every((id) => owner.get(id.toLowerCase()) === pageId.toLowerCase()))
        throw badRequest(`${prop.name}: unknown file, or the file belongs to another page.`, { property: prop.id })
  }
}

interface LinkChange {
  pageId: string
  item: Planned
}

/**
 * Changes the links of one relation for some rows, one row after the other. `set` replaces the links the actor can see;
 * links to pages the actor may not see stay, because nobody can remove what they do not know about. Adds the property to
 * the fields of the rows whose links changed.
 */
async function changeLinks(
  tx: Tx,
  schema: Schema,
  prop: Prop,
  storage: Storage,
  changes: readonly LinkChange[],
  log: LogEntry[],
  fieldsOf: ReadonlyMap<string, string[]>,
  others: Map<string, { databaseId: string; fields: Set<string> }>,
): Promise<void> {
  if (prop.def.type !== 'relation') throw new Error('not a relation')
  const config = prop.def.config
  const inverse = inverseOf(schema, prop)
  const list = (value: PropertyValue) => (normalize(prop, value) as string[] | null) ?? []
  const wishes = changes.map(({ pageId, item }) => ({
    pageId,
    given: 'set' in item ? list(item.set ?? null) : null,
    added: item.add ? list(item.add) : [],
    removed: item.remove ?? [],
  }))
  if (config.single && wishes.some(({ added }) => added.length > 1))
    throw badRequest(`${prop.name}: only one page.`, { property: prop.id })

  // Rows whose links can change: those of the change, and those that lose a page that takes only one link.
  const reverse: Storage = { ...storage, forward: !storage.forward }
  const inverseSingle = inverse?.def.type === 'relation' && inverse.def.config.single
  const wanted = [...new Set(wishes.flatMap(({ given, added }) => given ?? added))]
  const holders = inverseSingle ? await storedLinks(tx.db, reverse, wanted) : new Map<string, string[]>()
  const before = await storedLinks(tx.db, storage, [
    ...new Set([...wishes.map(({ pageId }) => pageId), ...[...holders.values()].flat()]),
  ])
  const shown = await visibleTargets(
    tx,
    config.databaseId,
    wishes.flatMap(({ pageId }) => before.get(pageId)!),
  )
  const targets = await visibleTargets(tx, config.databaseId, wanted)

  const links = new Map(before)
  for (const { pageId, given, added, removed } of wishes) {
    const unknown = (given ?? added).filter((id) => !targets.has(id))
    if (unknown.length) throw badRequest(`${prop.name}: unknown page.`, { property: prop.id, pages: unknown })
    if (config.role && (given ?? added).includes(pageId))
      throw badRequest(`${prop.name}: a row cannot be linked to itself.`, { property: prop.id })
    const now = links.get(pageId)!
    let after = given
      ? [...now.filter((id) => !shown.has(id) || given.includes(id)), ...given.filter((id) => !now.includes(id))]
      : applySetChange(
          now,
          added,
          removed.filter((id) => shown.has(id)),
        )
    const fresh = after.filter((id) => !now.includes(id))
    // A single relation keeps only the newest link.
    if (config.single && after.length > 1) after = [fresh.at(-1) ?? after.at(-1)!]
    links.set(pageId, after)
    if (!inverseSingle) continue
    // The other side holds only one link: whatever pointed to the new targets before is replaced.
    for (const target of after) {
      if (now.includes(target)) continue
      for (const holder of holders.get(target)!)
        if (holder !== pageId)
          links.set(
            holder,
            links.get(holder)!.filter((id) => id !== target),
          )
      holders.set(target, [pageId])
    }
  }

  const toAdd = difference(links, before)
  const toRemove = difference(before, links)
  if (toAdd.length === 0 && toRemove.length === 0) return
  const touched = [...new Set([...toAdd, ...toRemove].map(({ target }) => target))]
  const targetsBefore = inverse ? await storedLinks(tx.db, reverse, touched) : new Map<string, string[]>()
  await writeLinks(tx, storage, toAdd, toRemove)
  if (config.role === 'parent' || config.role === 'children') await refuseLoops(tx, prop, storage, toAdd)

  // Owners and targets whose values change get log entries with old and new links.
  const ownersBefore = new Map([...before].filter(([owner, old]) => !sameValue(old, links.get(owner))))
  const ownersAfter = await storedLinks(tx.db, storage, [...ownersBefore.keys()])
  for (const [owner, old] of ownersBefore) {
    const next = ownersAfter.get(owner) ?? []
    if (sameValue(old, next)) continue
    log.push({ pageId: owner, field: prop.id, fieldName: prop.name, oldValue: old, newValue: next })
    const fields = fieldsOf.get(owner)
    if (fields) fields.push(prop.id)
    else note(others, owner, schema.databaseId, prop.id)
  }
  if (!inverse) return
  const targetsAfter = await storedLinks(tx.db, reverse, touched)
  for (const [target, old] of targetsBefore) {
    const next = targetsAfter.get(target) ?? []
    if (sameValue(old, next)) continue
    log.push({ pageId: target, field: inverse.id, fieldName: inverse.name, oldValue: old, newValue: next })
    note(others, target, inverse.databaseId, inverse.id)
  }
}

interface Link {
  owner: string
  target: string
}

/** The links in `a` that are not in `b`, in order. */
function difference(a: ReadonlyMap<string, string[]>, b: ReadonlyMap<string, string[]>): Link[] {
  return [...a].flatMap(([owner, targets]) => {
    const others = b.get(owner) ?? []
    if (others === targets) return []
    const known = new Set(others)
    return targets.filter((target) => !known.has(target)).map((target) => ({ owner, target }))
  })
}

async function writeLinks(tx: Tx, storage: Storage, toAdd: readonly Link[], toRemove: readonly Link[]): Promise<void> {
  const [source, target] = storage.forward ? ['from_page', 'to_page'] : ['to_page', 'from_page']
  const pairs = (links: readonly Link[]) =>
    sql`unnest(${links.map((link) => link.owner)}::uuid[], ${links.map((link) => link.target)}::uuid[])`
  for (const part of chunks(toRemove, 1000))
    await sql`delete from relations r using ${pairs(part)} as l(owner, target)
      where r.database_id = ${storage.databaseId}::uuid and r.property_id = ${storage.propertyId}
        and ${sql.ref(`r.${source}`)} = l.owner and ${sql.ref(`r.${target}`)} = l.target`.execute(tx.db)
  // Separate timestamps keep the order in which the links were given, on both sides of the relation.
  const base = new Date()
  let place = 0
  for (const part of chunks(toAdd, 1000)) {
    await sql`insert into relations (database_id, property_id, ${sql.ref(source)}, ${sql.ref(target)}, created_at)
      select ${storage.databaseId}::uuid, ${storage.propertyId}::text, l.owner, l.target,
        ${base}::timestamptz + (${place}::bigint + l.place) * interval '1 microsecond'
      from ${pairs(part)} with ordinality as l(owner, target, place) on conflict do nothing`.execute(tx.db)
    place += part.length
  }
}

function note(
  others: Map<string, { databaseId: string; fields: Set<string> }>,
  pageId: string,
  databaseId: string,
  field: string,
) {
  const entry = others.get(pageId) ?? { databaseId, fields: new Set<string>() }
  entry.fields.add(field)
  others.set(pageId, entry)
}

async function visibleTargets(tx: Tx, databaseId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { rows } = await sql<{ id: string }>`
    select id from pages where id = any(${[...new Set(ids)]}::uuid[]) and database_id = ${databaseId}::uuid
      and deleted_at is null and not is_template and ${visible(tx.actor, 'view', 'pages.access_root')}`.execute(tx.db)
  return new Set(rows.map((row) => row.id))
}

/**
 * A row may not become its own ancestor. Looks at the links as they are after the change, under the relation lock, so
 * that two changes cannot form a loop together.
 */
async function refuseLoops(tx: Tx, prop: Prop, storage: Storage, added: readonly Link[]): Promise<void> {
  const parentSide = prop.def.type === 'relation' && prop.def.config.role === 'parent'
  // Links child → parent, whichever side stores them.
  const [child, parent] = parentSide === storage.forward ? ['from_page', 'to_page'] : ['to_page', 'from_page']
  const children = added.map((link) => (parentSide ? link.owner : link.target))
  const parents = added.map((link) => (parentSide ? link.target : link.owner))
  // Every loop contains a new link: up from its parent, the way must not lead back to its child.
  const { rows } = await sql<{ found: boolean }>`
    with recursive up as (
      select l.child, l.parent as id from unnest(${children}::uuid[], ${parents}::uuid[]) as l(child, parent)
      union
      select up.child, ${sql.ref(`r.${parent}`)} from relations r join up on ${sql.ref(`r.${child}`)} = up.id
      where r.database_id = ${storage.databaseId}::uuid and r.property_id = ${storage.propertyId}
    ) select exists (select 1 from up where id = child) as found`.execute(tx.db)
  if (rows[0]?.found) throw badRequest(`${prop.name}: this would make a row its own parent.`, { property: prop.id })
}
