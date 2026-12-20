import { z } from 'zod'
import { Icon, Id, Timestamp, Title } from './common.ts'

export const COLORS = [
  'default',
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const
export const Color = z.enum(COLORS)
export type Color = z.infer<typeof Color>

export const PROPERTY_TYPES = [
  'text',
  'number',
  'select',
  'multi_select',
  'status',
  'date',
  'person',
  'checkbox',
  'url',
  'email',
  'phone',
  'files',
  'relation',
  'rollup',
  'unique_id',
  'created_time',
  'created_by',
  'edited_time',
  'edited_by',
] as const
export const PropertyType = z.enum(PROPERTY_TYPES)
export type PropertyType = z.infer<typeof PropertyType>

/** Computed by the server, never written by clients. */
export const READ_ONLY_TYPES: readonly PropertyType[] = [
  'rollup',
  'unique_id',
  'created_time',
  'created_by',
  'edited_time',
  'edited_by',
]
/** Changed with `add` and `remove`, so that changes by two people both survive. */
export const SET_TYPES: readonly PropertyType[] = ['multi_select', 'person', 'files', 'relation']

/** Short id, unique within the database. Stable when the property is renamed. */
export const PropertyId = z.string().regex(/^[a-z0-9]{4,12}$/)
export const OptionId = z.string().regex(/^[a-z0-9]{4,12}$/)
export const SelectOption = z.object({
  id: OptionId,
  name: z.string().trim().min(1).max(200),
  color: Color.default('default'),
})
export type SelectOption = z.infer<typeof SelectOption>
export const STATUS_GROUPS = ['todo', 'in_progress', 'done'] as const
export const StatusGroup = z.enum(STATUS_GROUPS)
export type StatusGroup = z.infer<typeof StatusGroup>
export const StatusOption = SelectOption.extend({ group: StatusGroup })
export type StatusOption = z.infer<typeof StatusOption>

export const ROLLUP_FUNCTIONS = [
  'show_original',
  'show_unique',
  'count',
  'count_values',
  'count_unique',
  'count_empty',
  'percent_empty',
  'percent_not_empty',
  'checked',
  'unchecked',
  'percent_checked',
  'sum',
  'average',
  'median',
  'min',
  'max',
  'range',
  'earliest',
  'latest',
] as const
export const RollupFunction = z.enum(ROLLUP_FUNCTIONS)
export type RollupFunction = z.infer<typeof RollupFunction>

const config = {
  text: z.object({}),
  number: z.object({
    format: z.enum(['plain', 'integer', 'percent', 'euro', 'dollar', 'pound', 'bytes']).default('plain'),
    decimals: z.number().int().min(0).max(10).nullable().default(null),
  }),
  select: z.object({ options: z.array(SelectOption).max(1000).default([]) }),
  multi_select: z.object({ options: z.array(SelectOption).max(1000).default([]) }),
  status: z.object({
    options: z.array(StatusOption).min(1).max(1000),
    defaultOptionId: OptionId.nullable().default(null),
  }),
  date: z.object({ withTime: z.boolean().default(false), withEnd: z.boolean().default(false) }),
  person: z.object({ single: z.boolean().default(false), notify: z.boolean().default(true) }),
  checkbox: z.object({}),
  url: z.object({}),
  email: z.object({}),
  phone: z.object({}),
  files: z.object({}),
  relation: z.object({
    databaseId: Id,
    /** Property on the other side that shows the same links. Null for a one-way relation. */
    inverseId: PropertyId.nullable().default(null),
    single: z.boolean().default(false),
    /** Special use in the same database: `parent` is the "parent item" side of sub-items, `blocked_by` a dependency. */
    role: z.enum(['parent', 'children', 'blocked_by', 'blocking']).nullable().default(null),
  }),
  /** `propertyId` is a property of the related database, or `title`. */
  rollup: z.object({
    relationId: PropertyId,
    propertyId: z.union([PropertyId, z.literal('title')]),
    function: RollupFunction,
  }),
  unique_id: z.object({ prefix: z.string().max(10).default('') }),
  created_time: z.object({}),
  created_by: z.object({}),
  edited_time: z.object({}),
  edited_by: z.object({}),
}
const typed = <T extends PropertyType>(type: T) => z.object({ type: z.literal(type), config: config[type] })
export const PropertyDefinition = z.discriminatedUnion('type', [
  typed('text'),
  typed('number'),
  typed('select'),
  typed('multi_select'),
  typed('status'),
  typed('date'),
  typed('person'),
  typed('checkbox'),
  typed('url'),
  typed('email'),
  typed('phone'),
  typed('files'),
  typed('relation'),
  typed('rollup'),
  typed('unique_id'),
  typed('created_time'),
  typed('created_by'),
  typed('edited_time'),
  typed('edited_by'),
])
export type PropertyDefinition = z.infer<typeof PropertyDefinition>
export const Property = z.intersection(
  PropertyDefinition,
  z.object({
    id: PropertyId,
    name: z.string(),
    description: z.string().nullable(),
    /** Never published. */
    internal: z.boolean(),
  }),
)
export type Property = z.infer<typeof Property>
export const CreateProperty = z.intersection(
  PropertyDefinition,
  z.object({
    name: z.string().trim().min(1).max(200),
    description: z.string().max(2000).nullable().default(null),
    internal: z.boolean().default(false),
    /** For relations: also create the property on the other side, with this name. */
    inverseName: z.string().trim().min(1).max(200).optional(),
  }),
)
export type CreateProperty = z.input<typeof CreateProperty>

export const DateValue = z.object({
  /** `2030-01-31` or a date-time with offset. */
  start: z.string(),
  end: z.string().nullable().default(null),
})
export type DateValue = z.infer<typeof DateValue>

/**
 * Stored and transferred values by type:
 * text, url, email, phone: string; number: number; select, status: option id; multi_select: option ids;
 * date: DateValue; person: user ids; checkbox: boolean; files: file ids; relation: page ids;
 * rollup: RollupValue; unique_id: number; created_time, edited_time: timestamp; created_by, edited_by: user id.
 * A missing value is absent or null.
 */
export const PropertyValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), DateValue, z.null()])
export type PropertyValue = z.infer<typeof PropertyValue>
export const RollupValue = z.union([
  z.object({ kind: z.literal('number'), value: z.number().nullable() }),
  z.object({ kind: z.literal('date'), value: DateValue.nullable() }),
  /** `values` are raw values of the rolled-up property. */
  z.object({ kind: z.literal('list'), values: z.array(PropertyValue) }),
])
export type RollupValue = z.infer<typeof RollupValue>
export const PropertyValues = z.record(z.string(), z.union([PropertyValue, RollupValue]))
export type PropertyValues = z.infer<typeof PropertyValues>

/** Values in requests: the same shapes as PropertyValue, with upper bounds for texts and lists. */
const ListInput = z.array(z.string().max(1000))
const PropertyValueInput = z.union([
  z.string().max(1_000_000),
  z.number(),
  z.boolean(),
  ListInput.max(10_000),
  z.object({ start: z.string().max(100), end: z.string().max(100).nullable().default(null) }),
  z.null(),
])
/** A database has at most a few hundred properties; more keys can only be an attempt to waste memory. */
const fewKeys = (record: Record<string, unknown>) => Object.keys(record).length <= 500
const tooMany = 'At most 500 properties at once.'
/** `set` for single values (last write wins), `add`/`remove` for the types in SET_TYPES. */
export const ChangeProperties = z.object({
  set: z.record(PropertyId, PropertyValueInput).refine(fewKeys, tooMany).default({}),
  add: z.record(PropertyId, ListInput.max(1000)).refine(fewKeys, tooMany).default({}),
  remove: z.record(PropertyId, ListInput.max(1000)).refine(fewKeys, tooMany).default({}),
})
export type ChangeProperties = z.input<typeof ChangeProperties>

export const RelatedPage = z.object({ id: Id, title: Title, icon: Icon })
export type RelatedPage = z.infer<typeof RelatedPage>
export { Timestamp as PropertyTimestamp }
