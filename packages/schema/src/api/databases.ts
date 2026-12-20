import { z } from 'zod'
import { Author, Icon, Id, Timestamp, Title, UserRef } from './common.ts'
import {
  ChangeProperties,
  CreateProperty,
  Property,
  PropertyDefinition,
  PropertyId,
  PropertyValue,
  PropertyValues,
  RelatedPage,
} from './properties.ts'
import { boundedTree, MAX_FILTER_DEPTH } from './safety.ts'

/** `title` addresses the page title in filters, sorts and visible columns. */
export const FieldId = z.union([z.literal('title'), PropertyId])
export type FieldId = z.infer<typeof FieldId>

export const FILTER_OPERATORS = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'is_empty',
  'is_not_empty',
  'greater',
  'greater_or_equal',
  'less',
  'less_or_equal',
  /** For select, status, person, relation: value is a list; matches when any element fits. */
  'any_of',
  'none_of',
  'all_of',
  /** For status: value is a list of status groups. */
  'in_group',
  'not_in_group',
  /** For dates: value is a date, or a relative date such as `today`, `-7d`, `+1m`, `start_of_week`. */
  'before',
  'after',
  'on_or_before',
  'on_or_after',
  'on',
  'within',
  /** For dates with an end: the last day is the given day or later. A date without an end is its own last day. */
  'ends_on_or_after',
] as const
export const FilterOperator = z.enum(FILTER_OPERATORS)
export type FilterOperator = z.infer<typeof FilterOperator>
/** For `within`. Person filters accept the value `me` for the current user. */
export const DATE_RANGES = [
  'today',
  'this_week',
  'this_month',
  'this_year',
  'past_7d',
  'past_30d',
  'past_365d',
  'next_7d',
  'next_30d',
  'next_365d',
] as const

export const FilterCondition = z.object({
  kind: z.literal('condition'),
  field: FieldId,
  operator: FilterOperator,
  value: z
    .union([z.string().max(10_000), z.number(), z.boolean(), z.array(z.string().max(1000)).max(500), z.null()])
    .default(null),
})
export type FilterCondition = z.infer<typeof FilterCondition>
export interface FilterGroup {
  kind: 'and' | 'or'
  items: Filter[]
}
export type Filter = FilterCondition | FilterGroup
/** Unrolled to MAX_FILTER_DEPTH levels, so that hostile nesting gives a validation error, not a stack overflow. */
export const Filter = boundedTree<Filter>(
  MAX_FILTER_DEPTH,
  (below) =>
    z.discriminatedUnion('kind', [
      FilterCondition,
      z.object({ kind: z.enum(['and', 'or']), items: z.array(below).max(100) }),
    ]),
  z.never({ error: `Filters can be nested at most ${MAX_FILTER_DEPTH} levels deep.` }),
)
export const Sort = z.object({ field: FieldId, direction: z.enum(['asc', 'desc']) })
export type Sort = z.infer<typeof Sort>

export const AGGREGATES = [
  'count',
  'count_values',
  'count_unique',
  'count_empty',
  'percent_empty',
  'percent_not_empty',
  'sum',
  'average',
  'median',
  'min',
  'max',
  'checked',
  'unchecked',
  'percent_checked',
] as const
export const Aggregate = z.enum(AGGREGATES)
export type Aggregate = z.infer<typeof Aggregate>

export const VIEW_TYPES = ['table', 'board', 'list', 'gallery', 'calendar', 'timeline'] as const
export const ViewType = z.enum(VIEW_TYPES)
export type ViewType = z.infer<typeof ViewType>
/** Most columns a view can have, the title included. */
export const MAX_VIEW_COLUMNS = 200
const ViewColumn = z.object({
  field: FieldId,
  width: z.number().int().min(40).max(2000).nullable().default(null),
  wrap: z.boolean().default(false),
  aggregate: Aggregate.nullable().default(null),
})
export const ViewConfig = z.object({
  filter: Filter.nullable().default(null),
  sorts: z.array(Sort).max(10).default([]),
  groupBy: FieldId.nullable().default(null),
  /** For status: group by the option or by its group. For dates: by day, week, month or year. */
  groupMode: z.enum(['value', 'group', 'day', 'week', 'month', 'year']).default('value'),
  hiddenGroups: z.array(z.string()).max(1000).default([]),
  groupOrder: z.array(z.string()).max(1000).default([]),
  hideEmptyGroups: z.boolean().default(false),
  /** Visible columns in order. Properties that are not listed are hidden. */
  columns: z.array(ViewColumn).max(MAX_VIEW_COLUMNS).default([]),
  /** Board and gallery: what the card shows on top. */
  cover: z.enum(['none', 'page_cover', 'page_content']).default('none'),
  cardSize: z.enum(['small', 'medium', 'large']).default('medium'),
  /** Calendar and timeline. */
  dateField: PropertyId.nullable().default(null),
  endDateField: PropertyId.nullable().default(null),
  zoom: z.enum(['day', 'week', 'month', 'quarter', 'year']).default('month'),
  /** Show sub-items below their parent instead of as a flat list. */
  nested: z.boolean().default(false),
})
export type ViewConfig = z.infer<typeof ViewConfig>
export const View = z.object({ id: Id, databaseId: Id, name: z.string(), type: ViewType, config: ViewConfig })
export type View = z.infer<typeof View>
export const CreateView = z.object({
  name: z.string().trim().min(1).max(200),
  type: ViewType,
  config: ViewConfig.partial().default({}),
})
type WithoutDefaults<T extends z.ZodRawShape> = {
  [K in keyof T]: z.ZodOptional<T[K] extends z.ZodDefault<infer Inner extends z.ZodType> ? Inner : T[K]>
}
/**
 * Settings of a view for a change: only what is given changes. `ViewConfig.partial()` would not do, because zod still
 * fills in the defaults of the missing keys, which would overwrite the stored values.
 */
export const ViewConfigPatch = z.object(
  Object.fromEntries(
    Object.entries(ViewConfig.shape).map(([key, schema]) => [
      key,
      (schema instanceof z.ZodDefault ? (schema.unwrap() as z.ZodType) : schema).optional(),
    ]),
  ) as WithoutDefaults<typeof ViewConfig.shape>,
)
/**
 * A change of one column. Unlike `config.columns`, which replaces the whole list, it keeps what others change at the
 * same time. Settings of a column that is hidden (by now) are ignored, unless `shown` is set.
 */
export const ViewColumnChange = z.object({
  field: FieldId,
  /** Shows the column, as the last one unless `after` says where, or hides it. */
  shown: z.boolean().optional(),
  /** Moves the column behind this one; null = first. */
  after: FieldId.nullable().optional(),
  width: ViewColumn.shape.width.unwrap().optional(),
  wrap: ViewColumn.shape.wrap.unwrap().optional(),
  aggregate: ViewColumn.shape.aggregate.unwrap().optional(),
})
export type ViewColumnChange = z.infer<typeof ViewColumnChange>

export function changeColumns(
  columns: ViewConfig['columns'],
  changes: readonly ViewColumnChange[],
): ViewConfig['columns'] {
  const result = [...columns]
  for (const { field, shown, after, ...settings } of changes) {
    const index = result.findIndex((column) => column.field === field)
    // The title is always there and comes first, whether it is listed or not.
    const isTitle = field === 'title'
    if (shown === false) {
      if (index !== -1) result.splice(index, 1)
      continue
    }
    if (index === -1 && !shown && !isTitle) continue
    const column = { ...(result[index] ?? ViewColumn.parse({ field })) }
    if (settings.width !== undefined) column.width = settings.width
    if (settings.wrap !== undefined) column.wrap = settings.wrap
    if (settings.aggregate !== undefined) column.aggregate = settings.aggregate
    if (index !== -1 && after === undefined) {
      result[index] = column
      continue
    }
    if (index !== -1) result.splice(index, 1)
    const before = result.findIndex((other) => other.field === after)
    const first = after === null || (after === 'title' && before === -1) || (after === undefined && isTitle)
    // The column it should follow may be hidden by now: then it goes to the end.
    result.splice(first ? 0 : before === -1 ? result.length : before + 1, 0, column)
  }
  return result
}

export const UpdateView = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  type: ViewType.optional(),
  /** Every key that is given replaces the stored value as a whole. */
  config: ViewConfigPatch.optional(),
  /** Changes of single columns, one after the other, after `config`. */
  columns: z.array(ViewColumnChange).max(MAX_VIEW_COLUMNS).optional(),
  /** Hides or shows single groups, keeping the others in `config.hiddenGroups`. */
  groups: z
    .array(z.object({ key: z.string().max(1000), hidden: z.boolean() }))
    .max(1000)
    .optional(),
  after: Id.nullable().optional(),
})
export type UpdateView = z.input<typeof UpdateView>

export function changeGroups(
  hidden: readonly string[],
  changes: readonly { key: string; hidden: boolean }[],
): string[] {
  const result = new Set(hidden)
  for (const change of changes) {
    if (change.hidden) result.add(change.key)
    else result.delete(change.key)
  }
  return [...result]
}

export const Database = z.object({
  id: Id,
  title: Title,
  icon: Icon,
  properties: z.array(Property),
  views: z.array(View),
  /** Page whose content and property values new rows start with. */
  defaultTemplateId: Id.nullable(),
  templates: z.array(RelatedPage),
})
export type Database = z.infer<typeof Database>
export const CreateDatabase = z.object({
  spaceId: Id,
  parentId: Id.nullable(),
  title: Title.default(''),
  icon: Icon.default(null),
  properties: z.array(CreateProperty).max(200).default([]),
})
export const UpdateProperty = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
  internal: z.boolean().optional(),
  /**
   * Changes type or settings. A lossy change needs `confirmLoss`, see ConversionPreview. With the same type, only the
   * settings given in `config` change; the others keep their stored values (the server reads the request before zod
   * fills in defaults). With another type, `config` is the complete new configuration.
   */
  definition: PropertyDefinition.optional(),
  /**
   * Type and settings the change of `definition` started from. If they are different by now, for example because
   * somebody has added an option, the request is refused with `conflict` and nothing changes.
   */
  before: PropertyDefinition.optional(),
  confirmLoss: z.boolean().default(false),
  after: PropertyId.nullable().optional(),
})
export const ConversionPreview = z.object({
  rows: z.number().int(),
  converted: z.number().int(),
  lost: z.number().int(),
  /** Up to 20 values that cannot be converted. */
  examples: z.array(z.object({ pageId: Id, title: Title, value: z.string() })),
})
export type ConversionPreview = z.infer<typeof ConversionPreview>

export const Row = z.object({
  id: Id,
  title: Title,
  icon: Icon,
  cover: z.string().nullable(),
  properties: PropertyValues,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  /** With `nested`: number of sub-items that match the filter. */
  childCount: z.number().int().optional(),
})
export type Row = z.infer<typeof Row>
export const QueryDatabase = z.object({
  /** Filter, sorts and grouping of this view apply unless they are given here. */
  viewId: Id.optional(),
  /** Combined with the filter of the view by "and": for personal filters that are not saved. */
  extraFilter: Filter.nullable().optional(),
  filter: Filter.nullable().optional(),
  sorts: z.array(Sort).max(10).optional(),
  search: z.string().max(500).optional(),
  /** Only rows of this group (key from `groups`). */
  group: z
    .object({ field: FieldId, mode: ViewConfig.shape.groupMode.optional(), key: z.string().max(1000).nullable() })
    .optional(),
  /** Only sub-items of this row; null = only rows without a parent item. Needs a relation with role `parent`. */
  parentRowId: Id.nullable().optional(),
  /** IANA name, for relative dates and grouping by day. */
  timeZone: z.string().max(60).default('UTC'),
  limit: z.number().int().min(1).max(500).default(100),
  cursor: z.string().max(2000).nullable().optional(),
  /** Starts this many rows further down, for a jump in a long list. Instead of a cursor; go on with `nextCursor`. */
  offset: z.number().int().min(0).max(1_000_000).optional(),
})
export type QueryDatabase = z.input<typeof QueryDatabase>
export const QueryResult = z.object({
  rows: z.array(Row),
  nextCursor: z.string().nullable(),
  total: z.number().int(),
  /** Pages, users and files named in the values. Pages the reader may not see are missing here. */
  pages: z.record(z.string(), RelatedPage),
  users: z.record(z.string(), UserRef),
  files: z.record(z.string(), z.object({ id: Id, name: z.string(), mime: z.string() })),
})
export type QueryResult = z.infer<typeof QueryResult>
export const GroupSummary = z.object({
  /** Option id, user id, page id, `true`/`false`, date bucket, or null for "empty". */
  key: z.string().nullable(),
  count: z.number().int(),
  aggregates: z.record(z.string(), z.number().nullable()),
})
export const DatabaseSummary = z.object({
  total: z.number().int(),
  aggregates: z.record(z.string(), z.union([z.number(), z.string(), z.null()])),
  groups: z.array(GroupSummary),
})
export type DatabaseSummary = z.infer<typeof DatabaseSummary>

export const PropertyLogEntry = z.object({
  id: Id,
  at: Timestamp,
  author: Author,
  /** `title` or a property id. */
  field: z.string(),
  fieldName: z.string(),
  oldValue: PropertyValue,
  newValue: PropertyValue,
})
export type PropertyLogEntry = z.infer<typeof PropertyLogEntry>

// Additions for the database routes ----------------------------------------------------------------------------------

export const UpdateDatabase = z.object({ defaultTemplateId: Id.nullable().optional() })
export const CreateTemplate = z.object({ title: Title.default(''), icon: Icon.default(null) })
export const PreviewConversion = z.object({ definition: PropertyDefinition })

/** One row with the pages, people and files its values name. Answer of `PATCH /pages/:id/properties`. */
export const RowResult = z.object({
  row: Row,
  pages: QueryResult.shape.pages,
  users: QueryResult.shape.users,
  files: QueryResult.shape.files,
})
export type RowResult = z.infer<typeof RowResult>

export const BulkRows = z.object({
  /** All in one transaction: if one fails, nothing is changed. */
  rows: z
    .array(
      z.object({
        pageId: Id,
        change: ChangeProperties.optional(),
        /** Moves the row to the trash. */
        delete: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(1000),
})
export type BulkRows = z.input<typeof BulkRows>
export const BulkResult = z.object({ changed: z.number().int(), deleted: z.number().int() })
export type BulkResult = z.infer<typeof BulkResult>

export const ImportResult = z.object({
  /** How the letters were read. `guessed`: the file does not say it, so people should look at the result. */
  encoding: z.object({ name: z.string(), guessed: z.boolean() }),
  created: z.number().int(),
  /** Columns that had no property and were created as text. */
  createdProperties: z.array(z.object({ id: PropertyId, name: z.string() })),
  /** Columns that were left out, for example computed ones. */
  ignoredColumns: z.array(z.string()),
  /** Line numbers count the header as line 1. */
  rows: z.array(
    z.object({
      line: z.number().int(),
      pageId: Id.nullable(),
      problems: z.array(z.object({ column: z.string(), message: z.string() })),
    }),
  ),
})
export type ImportResult = z.infer<typeof ImportResult>
