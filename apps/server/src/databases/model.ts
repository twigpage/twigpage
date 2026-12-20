import {
  type Property,
  PropertyDefinition,
  type PropertyType,
  READ_ONLY_TYPES,
  type SelectOption,
} from '@twigpage/schema/api'
import { sql } from 'kysely'
import type { Db } from '../db/index.ts'

/** A property as the module works with it: the parsed definition plus the columns of `properties`. */
export interface Prop {
  databaseId: string
  id: string
  name: string
  description: string | null
  internal: boolean
  position: string
  createdAt: Date
  deletedAt: Date | null
  def: PropertyDefinition
}

export type RelationDef = Extract<PropertyDefinition, { type: 'relation' }>
export type RollupDef = Extract<PropertyDefinition, { type: 'rollup' }>
export type OptionDef = Extract<PropertyDefinition, { type: 'select' | 'multi_select' | 'status' }>

/** Everything a query or a change needs to know about the properties of one database and of related databases. */
export interface Schema {
  databaseId: string
  /** Active properties of this database, in order. */
  props: Prop[]
  /** Active and deleted properties of this database. */
  all: Map<string, Prop>
  /** Properties (also deleted ones) of databases that relations point to, by database id. */
  related: Map<string, Map<string, Prop>>
}

type PropertyRecord = {
  database_id: string
  id: string
  name: string
  description: string | null
  internal: boolean
  position: string
  created_at: Date
  deleted_at: Date | null
  type: PropertyType
  config: Record<string, unknown>
}

export function toProp(row: PropertyRecord): Prop {
  return {
    databaseId: row.database_id,
    id: row.id,
    name: row.name,
    description: row.description,
    internal: row.internal,
    position: row.position,
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
    def: PropertyDefinition.parse({ type: row.type, config: row.config }),
  }
}

export function toApiProperty(prop: Prop): Property {
  return { ...prop.def, id: prop.id, name: prop.name, description: prop.description, internal: prop.internal }
}

async function loadProps(db: Db, databaseIds: readonly string[]): Promise<Prop[]> {
  if (databaseIds.length === 0) return []
  const rows = await db
    .selectFrom('properties')
    .selectAll()
    .where('database_id', 'in', [...new Set(databaseIds)])
    .orderBy(sql`position collate "C"`)
    .orderBy('id')
    .execute()
  return rows.map(toProp)
}

export async function loadSchema(db: Db, databaseId: string): Promise<Schema> {
  const own = await loadProps(db, [databaseId])
  const all = new Map(own.map((prop) => [prop.id, prop]))
  const targets = new Set<string>()
  for (const prop of own) if (prop.def.type === 'relation') targets.add(prop.def.config.databaseId)
  targets.delete(databaseId)
  const related = new Map<string, Map<string, Prop>>([[databaseId, all]])
  for (const prop of await loadProps(db, [...targets])) {
    const map = related.get(prop.databaseId) ?? new Map()
    map.set(prop.id, prop)
    related.set(prop.databaseId, map)
  }
  return { databaseId, props: own.filter((prop) => !prop.deletedAt), all, related }
}

export const isReadOnly = (type: PropertyType): boolean => READ_ONLY_TYPES.includes(type)

export function relationDef(prop: Prop): RelationDef['config'] {
  if (prop.def.type !== 'relation') throw new Error(`Property ${prop.id} is not a relation`)
  return prop.def.config
}

export function inverseOf(schema: Schema, prop: Prop): Prop | undefined {
  const config = relationDef(prop)
  if (!config.inverseId) return undefined
  return schema.related.get(config.databaseId)?.get(config.inverseId)
}

/**
 * Where the links of a relation are stored. A two-way relation is stored once, under the older of both properties;
 * the other one reads the same rows from the opposite direction. `forward` means: `from_page` is the row that owns
 * the property.
 */
export interface Storage {
  databaseId: string
  propertyId: string
  forward: boolean
}

const older = (a: Prop, b: Prop): boolean => {
  if (a.createdAt.getTime() !== b.createdAt.getTime()) return a.createdAt < b.createdAt
  if (a.databaseId !== b.databaseId) return a.databaseId < b.databaseId
  return a.id < b.id
}

export function storageOf(prop: Prop, inverse: Prop | undefined): Storage {
  if (!inverse || older(prop, inverse)) return { databaseId: prop.databaseId, propertyId: prop.id, forward: true }
  return { databaseId: inverse.databaseId, propertyId: inverse.id, forward: false }
}

export const options = (def: PropertyDefinition): readonly SelectOption[] =>
  def.type === 'select' || def.type === 'multi_select' || def.type === 'status' ? def.config.options : []

/** The relation that makes sub-items: the `parent` side, or the `children` side read backwards. */
export function parentRelation(schema: Schema): { prop: Prop; childToParent: boolean } | null {
  for (const role of ['parent', 'children'] as const) {
    const prop = schema.props.find((p) => p.def.type === 'relation' && p.def.config.role === role)
    if (prop) return { prop, childToParent: role === 'parent' }
  }
  return null
}
