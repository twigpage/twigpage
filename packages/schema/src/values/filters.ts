import { Id } from '../api/common.ts'
import { DATE_RANGES, type Filter, type FilterCondition } from '../api/databases.ts'
import { type PropertyDefinition, STATUS_GROUPS } from '../api/properties.ts'
import { type DateRange, isDayValue, RELATIVE_DAYS } from './days.ts'
import { GROUP_OPERATORS, kindOf } from './kinds.ts'

/**
 * Whether the value of a filter condition fits its field and operator, as far as that can be told without the
 * database. The server refuses a condition for these reasons; the browser leaves out what the server would refuse.
 * Messages do not name the field: the caller puts its name in front.
 */

export const isUuid = (value: string): boolean => Id.safeParse(value).success

type Condition = Pick<FilterCondition, 'operator' | 'value'>

const NO_VALUE: readonly string[] = ['is_empty', 'is_not_empty']

/** A condition without a value is left out, not refused: an empty filter matches every row. */
export const missingValue = (c: Condition): boolean =>
  !NO_VALUE.includes(c.operator) &&
  (c.value === null || c.value === '' || (Array.isArray(c.value) && c.value.length === 0))

const optionsOf = (def: PropertyDefinition | null): readonly { id: string; name: string }[] =>
  def && (def.type === 'select' || def.type === 'multi_select' || def.type === 'status') ? def.config.options : []

const named = (options: readonly { id: string; name: string }[]) =>
  options.map((option) => `${option.name} (${option.id})`).join(', ') || 'none'

/**
 * Why one id of a condition cannot be right, or null: options must exist, people and pages need the form of an id.
 * Values of a saved view are not checked with this, because they were right once.
 */
export function idProblem(def: PropertyDefinition | null, c: Condition, id: string): string | null {
  if (GROUP_OPERATORS.includes(c.operator) || id === '') return null
  switch (kindOf(def)) {
    case 'option':
    case 'options': {
      const options = optionsOf(def)
      return options.some((option) => option.id === id) ? null : `"${id}" is no option id. Options: ${named(options)}.`
    }
    case 'people':
    case 'user':
      return id === 'me' || isUuid(id) ? null : `"${id}" is not the id of a person and not "me".`
    case 'relation':
      return isUuid(id) ? null : `"${id}" is not the id of a page.`
    default:
      return null
  }
}

/**
 * Why the value of a condition does not fit the kind of its field, or null. Expects an operator that fits the field
 * (`operatorsOf`); a missing value fits, because the condition is then left out.
 */
export function valueProblem(def: PropertyDefinition | null, c: Condition): string | null {
  if (NO_VALUE.includes(c.operator) || missingValue(c)) return null
  const kind = kindOf(def)
  const { operator, value } = c
  const text = () =>
    typeof value === 'string'
      ? null
      : `${operator} takes one value as text.${kind === 'text' ? '' : ' Use any_of or none_of for several.'}`
  const list = () => (typeof value === 'string' || Array.isArray(value) ? null : 'expected a list.')
  switch (kind) {
    case 'text':
      return text()
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : 'expected a number.'
    case 'option':
      if (operator === 'equals' || operator === 'not_equals') return text()
      if (operator === 'any_of' || operator === 'none_of') return list()
      return (
        list() ??
        ([value].flat().some((group) => !STATUS_GROUPS.includes(group as never))
          ? `unknown status group. Groups: ${STATUS_GROUPS.join(', ')}.`
          : null)
      )
    case 'options':
    case 'people':
    case 'relation':
    case 'list':
      return list()
    case 'user':
      return operator === 'equals' || operator === 'not_equals' ? text() : list()
    case 'checkbox':
      return typeof value === 'boolean' ? null : 'expected true or false.'
    case 'date':
      if (operator === 'within')
        return typeof value === 'string' && DATE_RANGES.includes(value as DateRange)
          ? null
          : `within takes one of ${DATE_RANGES.join(', ')}.`
      if (typeof value === 'string' && isDayValue(value)) return null
      return `expected a date such as 2030-01-31 or a relative one: ${RELATIVE_DAYS.join(', ')}, or +3d, -2w, +1m, -1y.${value !== null && DATE_RANGES.includes(value as DateRange) ? ' Ranges need the operator within.' : ''}`
    case 'files':
      return 'files can only be checked for being empty.'
  }
}

/** The values in a saved filter. They were right once, so they are not refused later. */
export function leftovers(filter: Filter | null | undefined): ReadonlySet<string> {
  if (!filter) return new Set()
  if (filter.kind === 'condition') return new Set([filter.value].flat().filter((value) => typeof value === 'string'))
  return new Set(filter.items.flatMap((item) => [...leftovers(item)]))
}
