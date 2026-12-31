import type { FilterOperator } from '../api/databases.ts'
import type { PropertyDefinition, RollupFunction } from '../api/properties.ts'

/**
 * Every field has a kind, and every kind a list of filter operators. The server builds its filters from these, the
 * filter menus offer them, and the agent tools list them, so that a filter made in one place is never refused in
 * another.
 */
export type Kind =
  'text' | 'number' | 'option' | 'options' | 'people' | 'user' | 'files' | 'checkbox' | 'date' | 'relation' | 'list'

export const ROLLUP_KIND: Record<RollupFunction, Kind> = {
  show_original: 'list',
  show_unique: 'list',
  count: 'number',
  count_values: 'number',
  count_unique: 'number',
  count_empty: 'number',
  percent_empty: 'number',
  percent_not_empty: 'number',
  checked: 'number',
  unchecked: 'number',
  percent_checked: 'number',
  sum: 'number',
  average: 'number',
  median: 'number',
  min: 'number',
  max: 'number',
  range: 'number',
  earliest: 'date',
  latest: 'date',
}

/** The kind of a property, or of the title if there is none. */
export function kindOf(def: PropertyDefinition | null): Kind {
  if (!def) return 'text'
  switch (def.type) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      return 'text'
    case 'number':
    case 'unique_id':
      return 'number'
    case 'select':
    case 'status':
      return 'option'
    case 'multi_select':
      return 'options'
    case 'person':
      return 'people'
    case 'created_by':
    case 'edited_by':
      return 'user'
    case 'files':
      return 'files'
    case 'checkbox':
      return 'checkbox'
    case 'date':
    case 'created_time':
    case 'edited_time':
      return 'date'
    case 'relation':
      return 'relation'
    case 'rollup':
      return ROLLUP_KIND[def.config.function]
  }
}

/** Other names of date operators, for callers of the API. Menus leave them out: `on` and `equals` mean the same. */
export const DATE_ALIASES: readonly FilterOperator[] = [
  'equals',
  'greater',
  'greater_or_equal',
  'less',
  'less_or_equal',
]

/** Operators of each kind, the most useful first: a new filter starts with the first. */
export const OPERATORS: Record<Kind, readonly FilterOperator[]> = {
  text: ['contains', 'not_contains', 'equals', 'not_equals', 'starts_with', 'ends_with', 'is_empty', 'is_not_empty'],
  number: ['equals', 'not_equals', 'greater', 'greater_or_equal', 'less', 'less_or_equal', 'is_empty', 'is_not_empty'],
  option: ['any_of', 'none_of', 'equals', 'not_equals', 'in_group', 'not_in_group', 'is_empty', 'is_not_empty'],
  options: ['any_of', 'none_of', 'all_of', 'contains', 'not_contains', 'is_empty', 'is_not_empty'],
  people: ['any_of', 'none_of', 'all_of', 'contains', 'not_contains', 'is_empty', 'is_not_empty'],
  relation: ['any_of', 'none_of', 'all_of', 'contains', 'not_contains', 'is_empty', 'is_not_empty'],
  list: ['contains', 'not_contains', 'any_of', 'none_of', 'is_empty', 'is_not_empty'],
  user: ['any_of', 'none_of', 'equals', 'not_equals', 'is_empty', 'is_not_empty'],
  files: ['is_not_empty', 'is_empty'],
  checkbox: ['equals', 'not_equals'],
  date: [
    'on',
    'before',
    'after',
    'on_or_before',
    'on_or_after',
    'within',
    'ends_on_or_after',
    'not_equals',
    'is_empty',
    'is_not_empty',
    ...DATE_ALIASES,
  ],
}

/** Status groups only make sense for status properties. */
export const GROUP_OPERATORS: readonly FilterOperator[] = ['in_group', 'not_in_group']

/** The operators the API takes for a property, or for the title if there is none. */
export const operatorsOf = (def: PropertyDefinition | null): readonly FilterOperator[] =>
  OPERATORS[kindOf(def)].filter((op) => def?.type === 'status' || !GROUP_OPERATORS.includes(op))
