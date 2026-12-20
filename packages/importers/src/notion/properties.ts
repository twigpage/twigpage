import { createHash } from 'node:crypto'
import type {
  Color,
  DateValue,
  PropertyDefinition,
  PropertyValue,
  RollupFunction,
  SelectOption,
  StatusGroup,
  StatusOption,
} from '@twigpage/schema/api'
import { sourceUrl } from './ids.ts'
import { plainText } from './rich-text.ts'
import type { DataSource, PropertySchema, PropertyValueObject, RichText, UserRef } from './types.ts'

/**
 * How a source property is carried over:
 * - `title`: the page title.
 * - `native`: a property of the same kind here.
 * - `relation`: a relation here; for two-way relations the other side is `inverse` and created together with it.
 * - `rollup`: a rollup here, computed by this application.
 * - `snapshot`: the value as it was (formulas, rollups and relations we cannot rebuild, places), reported.
 * - `verification`: the page verification, no property.
 * - `skip`: nothing to carry over (buttons), reported.
 */
export type PlanKind = 'title' | 'native' | 'relation' | 'inverse' | 'rollup' | 'snapshot' | 'verification' | 'skip'

export interface PropertyPlan {
  dataSourceId: string
  source: PropertySchema
  name: string
  kind: PlanKind
  definition: PropertyDefinition | null
  /** For `relation`: the source data source on the other side, and the synced property there. */
  relatedDataSourceId?: string
  inverseSourceId?: string
  /** Why a snapshot is needed, for the report. */
  reason?: string
}

const COLORS = new Set(['default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'])
const color = (value: unknown): Color => (typeof value === 'string' && COLORS.has(value) ? (value as Color) : 'default')

/** Stable short id for an option, derived from its source id; the same in every run. */
export function optionId(propertySourceId: string, option: { id?: string; name?: string }): string {
  const hash = createHash('sha256')
    .update(`${propertySourceId}:${option.id ?? option.name ?? ''}`)
    .digest()
  let out = ''
  for (const byte of hash.subarray(0, 10)) out += (byte % 36).toString(36)
  return out
}

const optionName = (name: unknown): string => {
  const trimmed = typeof name === 'string' ? name.trim() : ''
  return (trimmed || '(empty)').slice(0, 200)
}

interface SourceOption {
  id: string
  name: string
  color?: string
}

const options = (propertySourceId: string, list: SourceOption[] | undefined): SelectOption[] =>
  (list ?? []).map((o) => ({ id: optionId(propertySourceId, o), name: optionName(o.name), color: color(o.color) }))

function statusGroup(name: string, index: number, count: number): StatusGroup {
  const lower = name.toLowerCase()
  if (/complete|done|closed|finish|erledigt|fertig|abgeschlossen/.test(lower)) return 'done'
  if (/progress|doing|active|arbeit|bearbeitung/.test(lower)) return 'in_progress'
  if (/to-?do|not started|backlog|open|offen/.test(lower)) return 'todo'
  return index === 0 ? 'todo' : index === count - 1 ? 'done' : 'in_progress'
}

const NUMBER_FORMATS: Record<string, 'plain' | 'percent' | 'euro' | 'dollar' | 'pound'> = {
  number: 'plain',
  number_with_commas: 'plain',
  percent: 'percent',
  euro: 'euro',
  dollar: 'dollar',
  pound: 'pound',
}

const ROLLUP_FUNCTIONS: Record<string, RollupFunction> = {
  show_original: 'show_original',
  show_unique: 'show_unique',
  count: 'count',
  count_all: 'count',
  count_values: 'count_values',
  count_unique_values: 'count_unique',
  unique: 'count_unique',
  count_empty: 'count_empty',
  empty: 'count_empty',
  count_not_empty: 'count_values',
  not_empty: 'count_values',
  percent_empty: 'percent_empty',
  percent_not_empty: 'percent_not_empty',
  checked: 'checked',
  count_checked: 'checked',
  unchecked: 'unchecked',
  count_unchecked: 'unchecked',
  percent_checked: 'percent_checked',
  sum: 'sum',
  average: 'average',
  median: 'median',
  min: 'min',
  max: 'max',
  range: 'range',
  earliest_date: 'earliest',
  latest_date: 'latest',
}

/** Problems found while planning, for the report. */
export type PlanProblem = { kind: string; text: string; dataSourceId: string }

/**
 * Plans the properties of all data sources together, because relations and rollups depend on the other side.
 * `inScope` tells whether a data source is part of the import.
 */
export function planProperties(
  sources: readonly DataSource[],
  inScope: (dataSourceId: string) => boolean,
  problems: PlanProblem[],
): Map<string, PropertyPlan[]> {
  const plans = new Map<string, PropertyPlan[]>()
  for (const source of sources) plans.set(source.id, planOne(source, inScope, problems))
  pairInverses(plans)
  for (const source of sources) for (const plan of plans.get(source.id)!) planRollup(plan, plans, problems)
  return plans
}

function planOne(source: DataSource, inScope: (id: string) => boolean, problems: PlanProblem[]): PropertyPlan[] {
  const used = new Set<string>(['title'])
  const out: PropertyPlan[] = []
  for (const property of Object.values(source.properties)) {
    const plan: PropertyPlan = {
      dataSourceId: source.id,
      source: property,
      name: '',
      kind: 'native',
      definition: null,
    }
    planType(plan, inScope)
    if (plan.kind === 'snapshot' && plan.reason)
      problems.push({ kind: 'property_snapshot', text: `"${property.name}": ${plan.reason}`, dataSourceId: source.id })
    if (plan.kind === 'skip')
      problems.push({
        kind: 'property_skipped',
        text: `"${property.name}" (${property.type}) has no values to carry over.`,
        dataSourceId: source.id,
      })
    if (plan.kind !== 'title' && plan.kind !== 'verification' && plan.kind !== 'skip') {
      plan.name = uniqueName(property.name, used)
      if (plan.name !== property.name)
        problems.push({
          kind: 'property_renamed',
          text: `Property "${property.name}" is called "${plan.name}" here: names must be unique and not empty.`,
          dataSourceId: source.id,
        })
    } else {
      plan.name = property.name
    }
    out.push(plan)
  }
  return out
}

function uniqueName(name: string, used: Set<string>): string {
  const base = (name.trim() || 'Untitled property').slice(0, 190)
  let candidate = base
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${base} (${n})`
  used.add(candidate.toLowerCase())
  return candidate
}

function planType(plan: PropertyPlan, inScope: (id: string) => boolean): void {
  const p = plan.source
  const config = (p[p.type] ?? {}) as Record<string, unknown>
  const native = (definition: PropertyDefinition) => {
    plan.kind = 'native'
    plan.definition = definition
  }
  switch (p.type) {
    case 'title':
      plan.kind = 'title'
      return
    case 'rich_text':
      native({ type: 'text', config: {} })
      return
    case 'number': {
      const format = NUMBER_FORMATS[String(config['format'] ?? 'number')]
      if (!format) plan.reason = `number format "${String(config['format'])}" is shown as a plain number`
      native({ type: 'number', config: { format: format ?? 'plain', decimals: null } })
      return
    }
    case 'select':
    case 'multi_select':
      native({ type: p.type, config: { options: options(p.id, config['options'] as SourceOption[]) } })
      return
    case 'status':
      native(statusDefinition(p.id, config))
      return
    case 'date':
      native({ type: 'date', config: { withTime: false, withEnd: false } })
      return
    case 'people':
      native({ type: 'person', config: { single: false, notify: false } })
      return
    case 'files':
      native({ type: 'files', config: {} })
      return
    case 'checkbox':
    case 'url':
    case 'email':
      native({ type: p.type, config: {} })
      return
    case 'phone_number':
      native({ type: 'phone', config: {} })
      return
    case 'created_time':
    case 'created_by':
      native({ type: p.type, config: {} })
      return
    case 'last_edited_time':
      native({ type: 'edited_time', config: {} })
      return
    case 'last_edited_by':
      native({ type: 'edited_by', config: {} })
      return
    case 'unique_id':
      native({ type: 'unique_id', config: { prefix: String(config['prefix'] ?? '').slice(0, 10) } })
      return
    case 'verification':
      plan.kind = 'verification'
      return
    case 'button':
      plan.kind = 'skip'
      return
    case 'relation': {
      const related = String(config['data_source_id'] ?? '')
      if (!related || !inScope(related)) {
        plan.kind = 'snapshot'
        plan.reason = 'relation to a database outside the import, kept as a list of addresses'
        return
      }
      plan.kind = 'relation'
      plan.relatedDataSourceId = related
      const dual = config['dual_property'] as { synced_property_id?: string } | undefined
      if (config['type'] === 'dual_property' && dual?.synced_property_id) plan.inverseSourceId = dual.synced_property_id
      return
    }
    case 'rollup':
      plan.kind = 'rollup'
      return
    case 'formula':
      plan.kind = 'snapshot'
      plan.reason = `formula, imported as its current values (${String((config['expression'] as string | undefined) ?? '').slice(0, 300)})`
      return
    case 'place':
      plan.kind = 'snapshot'
      plan.reason = 'place, kept as text'
      return
    default:
      plan.kind = 'snapshot'
      plan.reason = `type "${p.type}" is not known here, kept as text`
  }
}

function statusDefinition(propertySourceId: string, config: Record<string, unknown>): PropertyDefinition {
  const list = (config['options'] as SourceOption[] | undefined) ?? []
  const groups = (config['groups'] as { name: string; option_ids: string[] }[] | undefined) ?? []
  const groupOf = new Map<string, StatusGroup>()
  groups.forEach((group, index) => {
    for (const id of group.option_ids ?? []) groupOf.set(id, statusGroup(group.name, index, groups.length))
  })
  const out: StatusOption[] = list.map((o) => ({
    id: optionId(propertySourceId, o),
    name: optionName(o.name),
    color: color(o.color),
    group: groupOf.get(o.id) ?? 'todo',
  }))
  if (out.length === 0)
    out.push({
      id: optionId(propertySourceId, { name: 'Not started' }),
      name: 'Not started',
      color: 'default',
      group: 'todo',
    })
  const defaultName = config['default_option']
  const fallback = list.find((o) => o.name === defaultName)
  return {
    type: 'status',
    config: { options: out, defaultOptionId: fallback ? optionId(propertySourceId, fallback) : null },
  }
}

/** For two-way relations only one side is created; the other becomes its inverse. */
function pairInverses(plans: Map<string, PropertyPlan[]>): void {
  for (const list of plans.values()) {
    for (const plan of list) {
      if (plan.kind !== 'relation' || !plan.inverseSourceId) continue
      const other = plans.get(plan.relatedDataSourceId!)?.find((p) => p.source.id === plan.inverseSourceId)
      if (!other || other === plan || other.kind !== 'relation') {
        plan.inverseSourceId = undefined
        continue
      }
      // The first one seen keeps the relation; the partner is marked so that it is not created twice.
      other.kind = 'inverse'
      other.inverseSourceId = plan.source.id
      const role = relationRole(plan, other)
      plan.definition = {
        type: 'relation',
        config: { databaseId: '', inverseId: null, single: role === 'parent', role },
      }
    }
  }
  for (const list of plans.values())
    for (const plan of list)
      if (plan.kind === 'relation' && !plan.definition)
        plan.definition = { type: 'relation', config: { databaseId: '', inverseId: null, single: false, role: null } }
}

/** Sub-items and dependencies inside one database are recognised by the usual names. */
function relationRole(
  plan: PropertyPlan,
  other: PropertyPlan,
): 'parent' | 'children' | 'blocked_by' | 'blocking' | null {
  if (plan.dataSourceId !== other.dataSourceId) return null
  const a = plan.source.name.toLowerCase()
  const b = other.source.name.toLowerCase()
  if (/^parent/.test(a) && /^sub/.test(b)) return 'parent'
  if (/^sub/.test(a) && /^parent/.test(b)) return 'children'
  if (/blocked by/.test(a) && /blocking/.test(b)) return 'blocked_by'
  if (/blocking/.test(a) && /blocked by/.test(b)) return 'blocking'
  return null
}

function planRollup(plan: PropertyPlan, plans: Map<string, PropertyPlan[]>, problems: PlanProblem[]): void {
  if (plan.kind !== 'rollup') return
  const config = (plan.source['rollup'] ?? {}) as Record<string, string | undefined>
  const fail = (reason: string) => {
    plan.kind = 'snapshot'
    plan.reason = `rollup ${reason}, imported as its current values`
    problems.push({
      kind: 'property_snapshot',
      text: `"${plan.source.name}": ${plan.reason}`,
      dataSourceId: plan.dataSourceId,
    })
  }
  const own = plans.get(plan.dataSourceId)!
  const relation = own.find(
    (p) =>
      p.source.id === config['relation_property_id'] ||
      (!config['relation_property_id'] && p.source.name === config['relation_property_name']),
  )
  if (!relation || (relation.kind !== 'relation' && relation.kind !== 'inverse')) {
    fail('over a relation that is not imported')
    return
  }
  const relatedId = relation.kind === 'relation' ? relation.relatedDataSourceId! : relatedOfInverse(relation)
  const target = plans
    .get(relatedId)
    ?.find(
      (p) =>
        p.source.id === config['rollup_property_id'] ||
        (!config['rollup_property_id'] && p.source.name === config['rollup_property_name']),
    )
  if (!target || !['title', 'native', 'relation', 'inverse'].includes(target.kind)) {
    fail('of a value that is not imported as such')
    return
  }
  const fn = ROLLUP_FUNCTIONS[config['function'] ?? '']
  if (!fn) {
    fail(`with the function "${config['function'] ?? ''}"`)
    return
  }
  plan.definition = { type: 'rollup', config: { relationId: '', propertyId: 'title', function: fn } }
}

const relatedOfInverse = (plan: PropertyPlan): string =>
  String(((plan.source['relation'] ?? {}) as Record<string, unknown>)['data_source_id'] ?? '')

/** Type of a snapshot property, from the values it holds: the most frequent kind wins. */
export function snapshotDefinition(
  plan: PropertyPlan,
  values: readonly (PropertyValueObject | undefined)[],
): PropertyDefinition {
  const votes = new Map<string, number>()
  for (const v of values) {
    const kind = snapshotKind(plan, v)
    if (kind) votes.set(kind, (votes.get(kind) ?? 0) + 1)
  }
  const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'text'
  if (best === 'number') return { type: 'number', config: { format: 'plain', decimals: null } }
  if (best === 'checkbox') return { type: 'checkbox', config: {} }
  if (best === 'date')
    return { type: 'date', config: { withTime: values.some((v) => /T/.test(JSON.stringify(v ?? ''))), withEnd: false } }
  return { type: 'text', config: {} }
}

function snapshotKind(plan: PropertyPlan, v: PropertyValueObject | undefined): string | null {
  if (!v) return null
  if (plan.source.type === 'formula') {
    const f = v['formula'] as { type?: string } | undefined
    return f?.type === 'number' ? 'number' : f?.type === 'boolean' ? 'checkbox' : f?.type === 'date' ? 'date' : 'text'
  }
  if (plan.source.type === 'rollup') {
    const r = v['rollup'] as { type?: string } | undefined
    return r?.type === 'number' ? 'number' : r?.type === 'date' ? 'date' : 'text'
  }
  return 'text'
}

/** The value of a snapshot property, matching `snapshotDefinition`. */
export function snapshotValue(definition: PropertyDefinition, v: PropertyValueObject | undefined): PropertyValue {
  if (!v) return null
  const inner = (v['formula'] ?? v['rollup']) as Record<string, unknown> | undefined
  const raw = inner ? inner[String(inner['type'])] : undefined
  switch (definition.type) {
    case 'number':
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
    case 'checkbox':
      return typeof raw === 'boolean' ? raw : null
    case 'date':
      return dateValue(raw as { start: string; end: string | null } | null)
    default: {
      const value = textOf(v)
      return value === '' ? null : value
    }
  }
}

const dateValue = (raw: { start: string; end: string | null } | null | undefined): DateValue | null =>
  raw?.start ? { start: raw.start, end: raw.end ?? null } : null

/** Any value as readable text, for snapshots. */
export function textOf(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v !== 'object') return String(v)
  const o = v as Record<string, unknown>
  const type = String(o['type'] ?? '')
  const inner = o[type]
  switch (type) {
    case 'title':
    case 'rich_text':
      return plainText(inner as RichText[])
    case 'select':
    case 'status':
      return (inner as { name?: string } | null)?.name ?? ''
    case 'multi_select':
      return ((inner as { name: string }[]) ?? []).map((x) => x.name).join(', ')
    case 'people':
      return ((inner as UserRef[]) ?? []).map((x) => x.name ?? x.person?.email ?? x.id).join(', ')
    case 'relation':
      return ((inner as { id: string }[]) ?? []).map((x) => sourceUrl(x.id)).join(', ')
    case 'date': {
      const d = inner as { start: string; end: string | null } | null
      return d ? (d.end ? `${d.start} – ${d.end}` : d.start) : ''
    }
    case 'files':
      return ((inner as { name?: string }[]) ?? []).map((x) => x.name ?? '').join(', ')
    case 'place': {
      const p = inner as { name?: string | null; address?: string | null; lat: number; lon: number } | null
      if (!p) return ''
      return [p.name, p.address, `${p.lat}, ${p.lon}`].filter(Boolean).join(', ')
    }
    case 'formula':
    case 'rollup': {
      const r = inner as Record<string, unknown> | null
      if (!r) return ''
      const kind = String(r['type'])
      if (kind === 'array') return ((r['array'] as unknown[]) ?? []).map(textOf).filter(Boolean).join(', ')
      if (kind === 'date') return textOf({ type: 'date', date: r['date'] })
      const raw = r[kind]
      return raw === null || raw === undefined || typeof raw === 'object' ? '' : String(raw)
    }
    case 'unique_id': {
      const u = inner as { prefix: string | null; number: number | null } | null
      return u?.number == null ? '' : u.prefix ? `${u.prefix}-${u.number}` : String(u.number)
    }
    default:
      return inner === null || inner === undefined
        ? ''
        : typeof inner === 'object'
          ? JSON.stringify(inner)
          : String(inner)
  }
}

export { dateValue }
