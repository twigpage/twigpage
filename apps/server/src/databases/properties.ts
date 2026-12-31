import {
  type ConversionPreview,
  CreateProperty,
  PropertyDefinition,
  type RollupFunction,
  type UpdateProperty,
} from '@twigpage/schema/api'
import type { Kind } from '@twigpage/schema/values'
import { sql } from 'kysely'
import type { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import { badRequest, conflict, notFound } from '../core/errors.ts'
import { shortId } from '../core/ids.ts'
import { refuseStale } from '../core/stale.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import { requirePage, visible } from '../permissions/index.ts'
import { writeLog } from './change.ts'
import { asText, type ConversionPlan, convert, type Lookup, type SourceRow } from './conversions.ts'
import { type Field, fieldOf } from './fields.ts'
import { storedLinks } from './links.ts'
import { lockSchema, lockSchemas } from './locks.ts'
import { inverseOf, loadSchema, type Prop, type Schema, type Storage, storageOf, toProp } from './model.ts'
import { positionAfter } from './positions.ts'
import { showInTables } from './views.ts'

/**
 * Changes of the schema: creating, changing, converting, deleting and restoring properties. They need the role `edit`
 * on the database. `full` would protect the schema better, but people who may edit a database expect to add a column
 * the way they add a row, and nothing here is lost for good: deleted properties can be restored, and every value
 * that a conversion drops is kept in `property_log`. `full` stays what it is everywhere else: the right to change
 * permissions.
 */

export type CreatePropertyInput = z.output<typeof CreateProperty>
export type UpdatePropertyInput = z.output<typeof UpdateProperty>

const MAX_PROPERTIES = 500

export async function requireDatabase(db: Db, actor: Actor, databaseId: string, role: 'view' | 'edit') {
  const access = await requirePage(db, actor, databaseId, role)
  if (access.page.kind !== 'database') throw notFound('Database')
  return access
}

async function newPropertyId(db: Db, databaseId: string): Promise<string> {
  for (;;) {
    const id = shortId()
    const taken = await db
      .selectFrom('properties')
      .select('id')
      .where('database_id', '=', databaseId)
      .where('id', '=', id)
      .executeTakeFirst()
    if (!taken) return id
  }
}

function checkName(schema: Schema, name: string, except: string | null = null): void {
  const lower = name.trim().toLowerCase()
  if (lower === 'title') throw badRequest('"Title" is the name of the title column.')
  if (schema.props.some((p) => p.id !== except && p.name.toLowerCase() === lower))
    throw conflict(`A property named "${name}" exists already.`)
}

const ROLLUP_NEEDS: Partial<Record<RollupFunction, Kind[]>> = {
  sum: ['number'],
  average: ['number'],
  median: ['number'],
  min: ['number'],
  max: ['number'],
  range: ['number', 'date'],
  earliest: ['date'],
  latest: ['date'],
  checked: ['checkbox'],
  unchecked: ['checkbox'],
  percent_checked: ['checkbox'],
}

const PAIRS = { parent: 'children', children: 'parent', blocked_by: 'blocking', blocking: 'blocked_by' } as const

/** Checks a definition against the database. Relations need `view` on the other database (`edit` when two-way). */
async function checkDefinition(tx: Tx, schema: Schema, def: PropertyDefinition, self: Prop | null): Promise<void> {
  switch (def.type) {
    case 'select':
    case 'multi_select':
    case 'status': {
      const ids = def.config.options.map((o) => o.id)
      if (new Set(ids).size !== ids.length) throw badRequest('Option ids must be unique.')
      if (def.type === 'status' && def.config.defaultOptionId && !ids.includes(def.config.defaultOptionId))
        throw badRequest('The default status must be one of the options.')
      return
    }
    case 'relation': {
      const { databaseId, role, single } = def.config
      await requireDatabase(tx.db, tx.actor, databaseId, 'view')
      if (role && databaseId !== schema.databaseId)
        throw badRequest('Roles are only for relations within one database.')
      if (role === 'parent' && !single) throw badRequest('A parent relation holds one page: set single.')
      if (role === 'parent' || role === 'children') {
        const other = schema.props.find(
          (p) =>
            p.id !== self?.id &&
            p.def.type === 'relation' &&
            p.def.config.role === role &&
            p.id !== def.config.inverseId,
        )
        if (other) throw conflict(`This database has a ${role} relation already: ${other.name}.`)
      }
      return
    }
    case 'rollup': {
      const relation = schema.props.find((p) => p.id === def.config.relationId)
      if (relation?.def.type !== 'relation') throw badRequest('The rollup needs a relation of this database.')
      const target = fieldOf(
        { ...schema, related: await relatedSchema(tx.db, schema, relation.def.config.databaseId) },
        relation.def.config.databaseId,
        def.config.propertyId,
      )
      if (!target) throw badRequest('The rolled-up property does not exist.')
      if (target.prop?.def.type === 'rollup') throw badRequest('A rollup cannot roll up another rollup.')
      const needs = ROLLUP_NEEDS[def.config.function]
      if (needs && !needs.includes(target.kind))
        throw badRequest(`${def.config.function} does not fit the type of ${target.name}.`)
      return
    }
    default:
      return
  }
}

async function relatedSchema(db: Db, schema: Schema, databaseId: string): Promise<Schema['related']> {
  if (schema.related.has(databaseId)) return schema.related
  const other = await loadSchema(db, databaseId)
  return new Map([...schema.related, [databaseId, other.all]])
}

async function insertProperty(
  tx: Tx,
  databaseId: string,
  input: { id: string; name: string; description: string | null; internal: boolean; def: PropertyDefinition },
  createdAt?: Date,
): Promise<Prop> {
  const position = await positionAfter(tx.db, 'properties', databaseId)
  const row = await tx.db
    .insertInto('properties')
    .values({
      database_id: databaseId,
      id: input.id,
      name: input.name,
      description: input.description,
      internal: input.internal,
      type: input.def.type,
      config: JSON.stringify(input.def.config),
      position,
      ...(createdAt ? { created_at: createdAt } : {}),
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  return toProp(row)
}

/** Creates a property; with `inverseName`, a relation gets its other side in the related database. */
export async function createProperty(tx: Tx, databaseId: string, raw: unknown): Promise<Prop> {
  const parsed = CreateProperty.safeParse(raw)
  if (!parsed.success) throw badRequest('The property is not valid.', parsed.error.issues)
  const input = parsed.data
  const { name, description, internal, inverseName } = input
  const def = definitionOf(input)
  const otherSide = def.type === 'relation' && inverseName !== undefined ? def.config.databaseId : databaseId
  // Both sides change the other database: that needs `edit` there as well.
  if (otherSide !== databaseId) await requireDatabase(tx.db, tx.actor, otherSide, 'edit')
  await lockSchemas(tx, [databaseId, otherSide])
  const schema = await loadSchema(tx.db, databaseId)
  if (schema.props.length >= MAX_PROPERTIES) throw badRequest(`A database has at most ${MAX_PROPERTIES} properties.`)
  checkName(schema, name)
  if (def.type === 'relation' && def.config.inverseId) throw badRequest('The other side is created with inverseName.')
  if (inverseName !== undefined && def.type !== 'relation') throw badRequest('Only relations have another side.')
  const id = await newPropertyId(tx.db, databaseId)
  if (def.type === 'relation' && inverseName !== undefined) {
    let otherId = await newPropertyId(tx.db, def.config.databaseId)
    while (otherId === id) otherId = await newPropertyId(tx.db, def.config.databaseId)
    const mine: PropertyDefinition = { ...def, config: { ...def.config, inverseId: otherId } }
    await checkDefinition(tx, schema, mine, null)
    const otherSchema = def.config.databaseId === databaseId ? schema : await loadSchema(tx.db, def.config.databaseId)
    const inverseRole = def.config.role ? PAIRS[def.config.role] : null
    checkName(otherSchema, inverseName, null)
    if (def.config.databaseId === databaseId && inverseName.toLowerCase() === name.toLowerCase())
      throw conflict('Both sides of the relation need different names.')
    const prop = await insertProperty(tx, databaseId, { id, name, description, internal, def: mine })
    await showInTables(tx, databaseId, prop)
    // One microsecond later: the older side stores the links, see `storageOf`.
    const other = await insertProperty(
      tx,
      def.config.databaseId,
      {
        id: otherId,
        name: inverseName,
        description: null,
        internal,
        def: {
          type: 'relation',
          config: { databaseId, inverseId: id, single: inverseRole === 'parent', role: inverseRole },
        },
      },
      new Date(prop.createdAt.getTime() + 1),
    )
    await showInTables(tx, def.config.databaseId, other)
    if (def.config.databaseId !== databaseId) await tx.emit('database.changed', { databaseId: def.config.databaseId })
    await tx.emit('database.changed', { databaseId })
    return prop
  }
  await checkDefinition(tx, schema, def, null)
  const prop = await insertProperty(tx, databaseId, { id, name, description, internal, def })
  await showInTables(tx, databaseId, prop)
  await tx.emit('database.changed', { databaseId })
  return prop
}

// zod's intersection keeps the extra keys; the definition is only type and config.
const definitionOf = (input: CreatePropertyInput): PropertyDefinition =>
  ({ type: input.type, config: input.config }) as PropertyDefinition

async function loadProp(
  tx: Tx | { db: Db },
  databaseId: string,
  propertyId: string,
): Promise<{ schema: Schema; prop: Prop }> {
  const schema = await loadSchema(tx.db, databaseId)
  const prop = schema.all.get(propertyId)
  if (!prop) throw notFound('Property')
  return { schema, prop }
}

/** Renames, describes, moves or converts a property. */
export async function updateProperty(
  tx: Tx,
  databaseId: string,
  propertyId: string,
  input: UpdatePropertyInput,
  givenConfigKeys?: readonly string[],
): Promise<{ prop: Prop; preview: ConversionPreview | null }> {
  await lockSchema(tx, databaseId)
  const { schema, prop } = await loadProp(tx, databaseId, propertyId)
  if (prop.deletedAt) throw badRequest('Restore the property first.')
  refuseStale(input.before, prop.def)
  const set: Record<string, unknown> = {}
  if (input.name !== undefined && input.name !== prop.name) {
    checkName(schema, input.name, prop.id)
    set.name = input.name
  }
  if (input.description !== undefined) set.description = input.description
  if (input.internal !== undefined) set.internal = input.internal
  if (input.after !== undefined)
    set.position = await positionAfter(tx.db, 'properties', databaseId, input.after, prop.id)
  if (Object.keys(set).length)
    await tx.db
      .updateTable('properties')
      .set(set)
      .where('database_id', '=', databaseId)
      .where('id', '=', propertyId)
      .execute()
  let preview: ConversionPreview | null = null
  const definition = input.definition && mergeSettings(prop.def, input.definition, givenConfigKeys)
  if (definition && JSON.stringify(definition) !== JSON.stringify(prop.def)) {
    preview = await convertProperty(tx, schema, prop, definition, input.confirmLoss)
  }
  await tx.emit('database.changed', { databaseId })
  const after = await loadProp(tx, databaseId, propertyId)
  return { prop: after.prop, preview }
}

/**
 * With the same type, settings that the request does not name keep their stored values instead of the defaults zod
 * filled in. Without the list of given keys (calls from code), the definition is taken as it is.
 */
function mergeSettings(
  current: PropertyDefinition,
  wanted: PropertyDefinition,
  given: readonly string[] | undefined,
): PropertyDefinition {
  if (!given || wanted.type !== current.type) return wanted
  const config: Record<string, unknown> = { ...current.config }
  for (const key of given) if (key in wanted.config) config[key] = (wanted.config as Record<string, unknown>)[key]
  return PropertyDefinition.parse({ type: wanted.type, config })
}

/** Which conversions are refused outright, before looking at any value. */
function checkConversion(prop: Prop, target: PropertyDefinition): void {
  const source = prop.def
  if (source.type === 'relation' && source.config.inverseId) {
    const same =
      target.type === 'relation' &&
      target.config.databaseId === source.config.databaseId &&
      target.config.inverseId === source.config.inverseId &&
      target.config.role === source.config.role
    if (!same)
      throw badRequest(
        'Both sides of a two-way relation share their links. Delete the other side before changing this one.',
      )
    return
  }
  if (target.type === 'relation') {
    if (target.config.inverseId) throw badRequest('The other side is created with a new property, not by converting.')
    if (target.config.role) throw badRequest('Relations for sub-items and dependencies are created as new properties.')
  }
  if (target.type === 'rollup' && target.config.relationId === prop.id) throw badRequest('A rollup cannot use itself.')
}

interface Loaded {
  rows: SourceRow[]
  lookup: Lookup
}

/** All rows of the database, also those in the trash, locked against changes until the conversion is done. */
async function loadSource(tx: Tx, schema: Schema, prop: Prop, target: PropertyDefinition): Promise<Loaded> {
  const { rows } = await sql<{
    id: string
    title: string
    value: unknown
    row_number: number | null
    created_at: Date
    updated_at: Date
    created_by: string | null
    updated_by: string | null
    visible: boolean
  }>`select id, title, properties -> ${prop.id} as value, row_number, created_at, updated_at, created_by, updated_by,
      ${visible(tx.actor, 'view', 'pages.access_root')} as visible
    from pages where database_id = ${schema.databaseId}::uuid order by id for no key update`.execute(tx.db)
  const ids = rows.map((row) => row.id)
  const links =
    prop.def.type === 'relation'
      ? await storedLinks(tx.db, storageOf(prop, inverseOf(schema, prop)), ids)
      : new Map<string, string[]>()
  const lookup: Lookup = { users: new Map(), files: new Map(), titles: new Map(), pagesByTitle: new Map() }
  const types = new Set([prop.def.type, target.type])
  if (['person', 'created_by', 'edited_by'].some((t) => types.has(t as never))) {
    const users = await tx.db
      .selectFrom('users')
      .select(['id', 'name', 'email'])
      .where('disabled_at', 'is', null)
      .execute()
    for (const user of users) lookup.users.set(user.id, { name: user.name, email: user.email })
  }
  if (prop.def.type === 'files') {
    const fileIds = rows.flatMap((row) => (Array.isArray(row.value) ? (row.value as string[]) : []))
    if (fileIds.length) {
      const files = await tx.db.selectFrom('files').select(['id', 'name']).where('id', 'in', fileIds).execute()
      for (const file of files) lookup.files.set(file.id, file.name)
    }
  }
  if (prop.def.type === 'relation') {
    const all = [...new Set([...links.values()].flat())]
    if (all.length) {
      const { rows: pages } = await sql<{ id: string; title: string }>`select id, title from pages
        where id = any(${all}::uuid[]) and ${visible(tx.actor, 'view', 'pages.access_root')}`.execute(tx.db)
      for (const page of pages) lookup.titles.set(page.id, page.title)
    }
  }
  if (target.type === 'relation') {
    const { rows: pages } = await sql<{ id: string; title: string }>`select id, title from pages
      where database_id = ${target.config.databaseId}::uuid and deleted_at is null and not is_template
        and ${visible(tx.actor, 'view', 'pages.access_root')} order by id`.execute(tx.db)
    for (const page of pages) {
      const key = page.title.trim().toLowerCase()
      if (key && !lookup.pagesByTitle.has(key)) lookup.pagesByTitle.set(key, page.id)
    }
  }
  return {
    rows: rows.map((row) => ({
      id: row.id,
      title: row.title,
      visible: row.visible,
      value: row.value,
      links: links.get(row.id) ?? [],
      rowNumber: row.row_number,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      createdBy: row.created_by,
      updatedBy: row.updated_by,
    })),
    lookup,
  }
}

/** Counts only rows the actor may see: the preview must not reveal hidden rows. */
function previewOf(prop: Prop, plan: ConversionPlan, loaded: Loaded): ConversionPreview {
  const byId = new Map(loaded.rows.map((row) => [row.id, row]))
  const shown = plan.results.filter((result) => byId.get(result.id)!.visible)
  const lost = shown.filter((result) => result.lost)
  return {
    rows: shown.length,
    converted: shown.filter((result) => result.hadValue && !result.lost).length,
    lost: lost.length,
    examples: lost.slice(0, 20).map((result) => {
      const row = byId.get(result.id)!
      const text = asText(row.value, prop.def, row, loaded.lookup) ?? JSON.stringify(row.value ?? row.links)
      return { pageId: row.id, title: row.title, value: text.slice(0, 500) }
    }),
  }
}

export async function previewConversion(
  tx: Tx,
  databaseId: string,
  propertyId: string,
  wanted: PropertyDefinition,
  givenConfigKeys?: readonly string[],
): Promise<ConversionPreview> {
  const { schema, prop } = await loadProp(tx, databaseId, propertyId)
  if (prop.deletedAt) throw badRequest('Restore the property first.')
  const target = mergeSettings(prop.def, wanted, givenConfigKeys)
  checkConversion(prop, target)
  await checkDefinition(tx, schema, target, prop)
  const loaded = await loadSource(tx, schema, prop, target)
  return previewOf(prop, convert(prop, target, loaded.rows, loaded.lookup), loaded)
}

/**
 * Converts the values of a property and changes its definition. Without `confirmLoss`, a change that loses values
 * the actor can see is refused with the preview. Every lost value is written to `property_log`, also of rows the actor
 * cannot see.
 */
async function convertProperty(
  tx: Tx,
  schema: Schema,
  prop: Prop,
  target: PropertyDefinition,
  confirmLoss: boolean,
): Promise<ConversionPreview> {
  checkConversion(prop, target)
  await checkDefinition(tx, schema, target, prop)
  const loaded = await loadSource(tx, schema, prop, target)
  const plan = convert(prop, target, loaded.rows, loaded.lookup)
  const preview = previewOf(prop, plan, loaded)
  if (preview.lost > 0 && !confirmLoss) throw conflict('Some values would be lost. Confirm to go on.', preview)

  const byId = new Map(loaded.rows.map((row) => [row.id, row]))
  const changed = plan.results.filter((result) => result.changed)
  if (target.type !== 'relation') {
    for (let i = 0; i < changed.length; i += 1000) {
      const part = changed.slice(i, i + 1000)
      await sql`update pages p set properties = case when v.value is null then p.properties - ${prop.id}::text
          else p.properties || jsonb_build_object(${prop.id}::text, v.value) end
        from unnest(${part.map((r) => r.id)}::uuid[], ${part.map((r) => (r.value === null ? null : JSON.stringify(r.value)))}::jsonb[]) as v(id, value)
        where p.id = v.id`.execute(tx.db)
    }
  } else {
    await sql`update pages set properties = properties - ${prop.id}::text
      where database_id = ${schema.databaseId}::uuid and properties ? ${prop.id}`.execute(tx.db)
  }
  if (prop.def.type === 'relation' && target.type === 'relation') {
    // Same relation with other settings (single): only the links of changed rows are replaced, wherever they are stored.
    const storage = storageOf(prop, inverseOf(schema, prop))
    for (const result of changed) await replaceLinks(tx, storage, result.id, result.links ?? [])
  } else if (prop.def.type === 'relation' || target.type === 'relation') {
    // A one-way relation stores its links under its own id; two-way ones never get here (see checkConversion).
    await sql`delete from relations where database_id = ${schema.databaseId}::uuid and property_id = ${prop.id}`.execute(
      tx.db,
    )
  }
  await tx.db
    .updateTable('properties')
    .set({ type: plan.definition.type, config: JSON.stringify(plan.definition.config) })
    .where('database_id', '=', schema.databaseId)
    .where('id', '=', prop.id)
    .execute()
  if (target.type === 'relation' && prop.def.type !== 'relation') {
    const storage: Storage = { databaseId: schema.databaseId, propertyId: prop.id, forward: true }
    for (const result of plan.results)
      if (result.links?.length) await replaceLinks(tx, storage, result.id, result.links)
  }
  await writeLog(
    tx,
    plan.results
      .filter((result) => result.lost)
      .map((result) => {
        const row = byId.get(result.id)!
        return {
          pageId: result.id,
          field: prop.id,
          fieldName: prop.name,
          oldValue: prop.def.type === 'relation' ? row.links : (row.value ?? null),
          newValue: target.type === 'relation' ? result.links : result.value,
        }
      }),
  )
  return preview
}

async function replaceLinks(tx: Tx, storage: Storage, owner: string, links: readonly string[]): Promise<void> {
  const [source, target] = storage.forward ? ['from_page', 'to_page'] : ['to_page', 'from_page']
  await sql`delete from relations where database_id = ${storage.databaseId}::uuid and property_id = ${storage.propertyId}
    and ${sql.ref(source)} = ${owner}::uuid`.execute(tx.db)
  if (links.length === 0) return
  const base = Date.now()
  await tx.db
    .insertInto('relations')
    .values(
      links.map((link, index) => ({
        database_id: storage.databaseId,
        property_id: storage.propertyId,
        [source]: owner,
        [target]: link,
        created_at: new Date(base + index),
      })) as { database_id: string; property_id: string; from_page: string; to_page: string; created_at: Date }[],
    )
    .onConflict((oc) => oc.doNothing())
    .execute()
}

export async function deleteProperty(tx: Tx, databaseId: string, propertyId: string): Promise<void> {
  await lockSchema(tx, databaseId)
  const { prop } = await loadProp(tx, databaseId, propertyId)
  if (prop.deletedAt) return
  await tx.db
    .updateTable('properties')
    .set({ deleted_at: sql`now()` })
    .where('database_id', '=', databaseId)
    .where('id', '=', propertyId)
    .execute()
  await tx.emit('database.changed', { databaseId })
}

export async function restoreProperty(tx: Tx, databaseId: string, propertyId: string): Promise<Prop> {
  await lockSchema(tx, databaseId)
  const { schema, prop } = await loadProp(tx, databaseId, propertyId)
  if (!prop.deletedAt) return prop
  checkName(schema, prop.name, prop.id)
  if (prop.def.type === 'relation' && (prop.def.config.role === 'parent' || prop.def.config.role === 'children'))
    await checkDefinition(tx, schema, prop.def, prop)
  await tx.db
    .updateTable('properties')
    .set({ deleted_at: null })
    .where('database_id', '=', databaseId)
    .where('id', '=', propertyId)
    .execute()
  await tx.emit('database.changed', { databaseId })
  return (await loadProp(tx, databaseId, propertyId)).prop
}

export type { Field }
