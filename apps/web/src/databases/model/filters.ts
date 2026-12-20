import type {
  ChangeProperties,
  Filter,
  FilterCondition,
  FilterGroup,
  FilterOperator,
  Property,
  PropertyType,
  RollupFunction,
  Sort,
} from '@twigpage/schema/api'
import { DATE_RANGES } from '@twigpage/schema/api'

/**
 * Filters as the server understands them (`apps/server/src/databases/filter.ts`): every field has a kind, and every
 * kind a list of operators. The editor offers only what fits, so a saved filter is never refused.
 */
export type FieldKind =
  'text' | 'number' | 'option' | 'options' | 'people' | 'user' | 'files' | 'checkbox' | 'date' | 'relation' | 'list'

const ROLLUP_NUMBER: RollupFunction[] = [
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
]

const KIND: Record<Exclude<PropertyType, 'rollup'>, FieldKind> = {
  text: 'text',
  url: 'text',
  email: 'text',
  phone: 'text',
  number: 'number',
  unique_id: 'number',
  select: 'option',
  status: 'option',
  multi_select: 'options',
  person: 'people',
  created_by: 'user',
  edited_by: 'user',
  files: 'files',
  checkbox: 'checkbox',
  date: 'date',
  created_time: 'date',
  edited_time: 'date',
  relation: 'relation',
}

export function kindOf(prop: Property | null): FieldKind {
  if (!prop) return 'text'
  if (prop.type === 'rollup') {
    const fn = prop.config.function
    if (ROLLUP_NUMBER.includes(fn)) return 'number'
    return fn === 'earliest' || fn === 'latest' ? 'date' : 'list'
  }
  return KIND[prop.type]
}

export const OPERATORS: Record<FieldKind, readonly FilterOperator[]> = {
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
  ],
}

/** Status groups only make sense for status properties. */
export function operatorsFor(prop: Property | null): readonly FilterOperator[] {
  const ops = OPERATORS[kindOf(prop)]
  if (prop?.type !== 'status') return ops.filter((op) => op !== 'in_group' && op !== 'not_in_group')
  return ops
}

const NO_VALUE: FilterOperator[] = ['is_empty', 'is_not_empty']
export const needsValue = (op: FilterOperator): boolean => !NO_VALUE.includes(op)

export type ValueInput =
  'none' | 'text' | 'number' | 'option' | 'options' | 'groups' | 'people' | 'date' | 'range' | 'checkbox' | 'relation'

/** Which input the value of a condition needs. */
export function valueInput(prop: Property | null, op: FilterOperator): ValueInput {
  if (!needsValue(op)) return 'none'
  const kind = kindOf(prop)
  if (op === 'in_group' || op === 'not_in_group') return 'groups'
  switch (kind) {
    case 'text':
    case 'list':
      return op === 'any_of' || op === 'none_of' ? 'options' : 'text'
    case 'number':
      return 'number'
    case 'option':
      return op === 'equals' || op === 'not_equals' ? 'option' : 'options'
    case 'options':
      return op === 'contains' || op === 'not_contains' ? 'option' : 'options'
    case 'people':
    case 'user':
      return 'people'
    case 'relation':
      return 'relation'
    case 'checkbox':
      return 'checkbox'
    case 'date':
      return op === 'within' ? 'range' : 'date'
    case 'files':
      return 'none'
  }
}

export const isListInput = (input: ValueInput, op: FilterOperator): boolean =>
  input === 'options' ||
  input === 'groups' ||
  ((input === 'people' || input === 'relation') && !['equals', 'not_equals', 'contains', 'not_contains'].includes(op))

export function defaultCondition(field: string, prop: Property | null): FilterCondition {
  const operator = operatorsFor(prop)[0]!
  return { kind: 'condition', field, operator, value: defaultValue(prop, operator) }
}

export function defaultValue(prop: Property | null, op: FilterOperator): FilterCondition['value'] {
  const input = valueInput(prop, op)
  if (input === 'checkbox') return true
  if (input === 'range') return 'this_week'
  if (input === 'date') return 'today'
  if (isListInput(input, op)) return []
  return null
}

/** Keeps what still fits when the operator changes: a single option becomes a list and the other way round. */
export function changeOperator(condition: FilterCondition, prop: Property | null, op: FilterOperator): FilterCondition {
  const before = valueInput(prop, condition.operator)
  const after = valueInput(prop, op)
  const wasList = isListInput(before, condition.operator)
  const isList = isListInput(after, op)
  const family = (input: ValueInput) => (input === 'option' ? 'options' : input)
  const current = condition.value
  let value: FilterCondition['value']
  if (after === 'none') value = null
  else if (family(before) !== family(after)) value = defaultValue(prop, op)
  else if (isList && !wasList) value = typeof current === 'string' && current ? [current] : []
  else if (!isList && wasList) value = Array.isArray(current) ? (current[0] ?? null) : current
  else value = current
  return { ...condition, operator: op, value }
}

/** The filter as simple chips: null when it needs the nested editor (an "or" or a nested group). */
export function asChips(filter: Filter | null): FilterCondition[] | null {
  if (!filter) return []
  if (filter.kind === 'condition') return [filter]
  if (filter.kind === 'and' && filter.items.every((item) => item.kind === 'condition'))
    return filter.items as FilterCondition[]
  return null
}

export const fromChips = (conditions: FilterCondition[]): Filter | null =>
  conditions.length === 0 ? null : { kind: 'and', items: conditions }

export function countConditions(filter: Filter | null): number {
  if (!filter) return 0
  if (filter.kind === 'condition') return 1
  return filter.items.reduce((sum, item) => sum + countConditions(item), 0)
}

export const isGroup = (filter: Filter): filter is FilterGroup => filter.kind !== 'condition'

/** Removes empty groups and groups with a single item, which the nested editor may leave behind. */
export function tidy(filter: Filter | null): Filter | null {
  if (!filter) return null
  if (filter.kind === 'condition') return filter
  const items = filter.items.map(tidy).filter((item): item is Filter => item !== null)
  if (items.length === 0) return null
  return { kind: filter.kind, items }
}

/** Replaces the item at `path` (indexes into nested groups). `null` removes it. */
export function updateAt(filter: FilterGroup, path: number[], next: Filter | null): FilterGroup {
  const [index, ...rest] = path
  if (index === undefined) return filter
  const items = [...filter.items]
  if (rest.length === 0) {
    if (next === null) items.splice(index, 1)
    else items[index] = next
  } else {
    const child = items[index]
    if (!child || child.kind === 'condition') return filter
    items[index] = updateAt(child, rest, next)
  }
  return { ...filter, items }
}

/** The filter as a group, for the nested editor. */
export const asGroup = (filter: Filter | null): FilterGroup =>
  !filter ? { kind: 'and', items: [] } : filter.kind === 'condition' ? { kind: 'and', items: [filter] } : filter

/** Fields a filter refers to, so deleted properties can be pointed out. */
export function fieldsOf(filter: Filter | null): string[] {
  if (!filter) return []
  if (filter.kind === 'condition') return [filter.field]
  return filter.items.flatMap(fieldsOf)
}

/**
 * Values a new row gets so that it shows up in a filtered view: for simple "is"/"contains" conditions joined by "and".
 * Anything ambiguous is left alone.
 */
export function valuesForNewRow(filter: Filter | null, props: readonly Property[], me: string): ChangeProperties {
  const change: { set: Record<string, string | number | boolean>; add: Record<string, string[]> } = { set: {}, add: {} }
  const conditions = filter?.kind === 'condition' ? [filter] : filter?.kind === 'and' ? filter.items : []
  for (const c of conditions) {
    if (c.kind !== 'condition' || c.field === 'title') continue
    const prop = props.find((p) => p.id === c.field)
    if (!prop) continue
    const list = Array.isArray(c.value) ? c.value : typeof c.value === 'string' ? [c.value] : []
    const one = list.length === 1 ? list[0]! : null
    switch (prop.type) {
      case 'select':
      case 'status':
        if ((c.operator === 'equals' || c.operator === 'any_of') && one) change.set[prop.id] = one
        break
      case 'multi_select':
      case 'person':
      case 'relation':
        if (['contains', 'any_of', 'all_of'].includes(c.operator) && list.length)
          change.add[prop.id] = list.map((v) => (v === 'me' ? me : v))
        break
      case 'checkbox':
        if (typeof c.value === 'boolean') change.set[prop.id] = c.operator === 'equals' ? c.value : !c.value
        break
      case 'text':
        if (c.operator === 'equals' && typeof c.value === 'string' && c.value) change.set[prop.id] = c.value
        break
      case 'number':
        if (c.operator === 'equals' && typeof c.value === 'number') change.set[prop.id] = c.value
        break
    }
  }
  return change
}

/** Callers of the API may write these for dates too. */
const DATE_OPERATORS: readonly FilterOperator[] = ['equals', 'greater', 'greater_or_equal', 'less', 'less_or_equal']
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const DAY = /^(\d{4}-\d\d-\d\d.*|[+-]\d{1,4}[dwmy]|today|yesterday|tomorrow|(start|end)_of_(week|month|year))$/i

const propOf = (field: string, props: readonly Property[]): Property | null | undefined =>
  field === 'title' ? null : props.find((prop) => prop.id === field)

/** The condition without what the server would refuse; null if nothing of it is left. */
function fittingCondition(
  c: FilterCondition,
  props: readonly Property[],
  saved: ReadonlySet<string>,
): FilterCondition | null {
  const prop = propOf(c.field, props)
  if (prop === undefined) return null
  const kind = kindOf(prop)
  if (!operatorsFor(prop).includes(c.operator) && !(kind === 'date' && DATE_OPERATORS.includes(c.operator))) return null
  const { value } = c
  if (!needsValue(c.operator) || value === null || value === '' || (Array.isArray(value) && !value.length)) return c
  const only = (right: (id: string) => boolean): FilterCondition | null => {
    if (typeof value === 'string') return right(value) ? c : null
    if (!Array.isArray(value)) return null
    const left = value.filter(right)
    return left.length === value.length ? c : left.length ? { ...c, value: left } : null
  }
  const when = (right: boolean) => (right ? c : null)
  if (c.operator === 'in_group' || c.operator === 'not_in_group') return only(() => true)
  switch (kind) {
    case 'text':
      return when(typeof value === 'string')
    case 'number':
      return when(typeof value === 'number')
    case 'checkbox':
      return when(typeof value === 'boolean')
    case 'date':
      if (typeof value !== 'string') return null
      return when(c.operator === 'within' ? DATE_RANGES.some((range) => range === value) : DAY.test(value))
    case 'option':
    case 'options': {
      const options = prop && 'options' in prop.config ? prop.config.options : []
      return only((id) => saved.has(id) || options.some((option) => option.id === id))
    }
    case 'people':
    case 'user':
      return only((id) => id === 'me' || UUID.test(id) || saved.has(id))
    case 'relation':
      return only((id) => UUID.test(id) || saved.has(id))
    case 'list':
      return only(() => true)
    case 'files':
      return null
  }
}

const valuesOf = (filter: Filter | null): string[] => {
  if (!filter) return []
  if (filter.kind !== 'condition') return filter.items.flatMap(valuesOf)
  return [filter.value].flat().filter((value) => typeof value === 'string')
}

/**
 * A filter that only one person sees, without the conditions that no longer fit: somebody else may have deleted or
 * converted the property, or deleted the option. The server refuses the whole query because of one of them. `saved` is
 * the filter of the view itself, whose values the server accepts. The same object comes back if everything fits.
 */
export function fittingFilter(filter: Filter, props: readonly Property[], saved: Filter | null): Filter | null {
  const known = new Set(valuesOf(saved))
  const walk = (node: Filter): Filter | null => {
    if (node.kind === 'condition') return fittingCondition(node, props, known)
    const items = node.items.map(walk)
    if (items.every((item, i) => item === node.items[i])) return node
    const left = items.filter((item) => item !== null)
    return left.length ? { ...node, items: left } : null
  }
  return walk(filter)
}

/** The same for the order of the rows. */
export function fittingSorts(sorts: Sort[], props: readonly Property[]): Sort[] {
  const left = sorts.filter((sort) => {
    const prop = propOf(sort.field, props)
    return prop !== undefined && !['relation', 'files', 'list'].includes(kindOf(prop))
  })
  return left.length === sorts.length ? sorts : left
}
