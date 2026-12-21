import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ChangeProperties, Color, Database, Property, View, ViewConfig } from '@twigpage/schema/api'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { dbApi } from '../api.ts'
import { OptionPill, PersonChip, StatusPill } from '../cells/CellView.tsx'
import { dbKeys, type RowSet, type RowSpec, rowSetQuery, summaryBody } from '../data.ts'
import { addDays, toDate } from '../model/dates.ts'
import { optionsOf, type Refs } from '../model/values.ts'
import { fieldProp } from '../toolbar/FilterEditor.tsx'

export interface GroupInfo {
  key: string | null
  count: number
}

/** Groups of a view from the server's summary, in the view's order, without hidden ones unless asked. */
export function useGroups(database: Database, view: View, spec: RowSpec, enabled: boolean) {
  const summary = useQuery({
    queryKey: dbKeys.summary(database.id, spec),
    queryFn: ({ signal }) => dbApi.summary(database.id, summaryBody(spec), signal),
    enabled,
    placeholderData: (previous) => previous,
  })
  const hidden = new Set(view.config.hiddenGroups)
  const all = summary.data?.groups ?? []
  return {
    summary,
    groups: all.filter((g) => !hidden.has(keyId(g.key))),
    hiddenGroups: all.filter((g) => hidden.has(keyId(g.key))),
  }
}

/** Hidden groups and the group order store keys as text; the group without a value is `__empty__`. */
export const keyId = (key: string | null): string => key ?? '__empty__'

/** Subscribes to one row set per spec. */
export function useRowSets(databaseId: string, specs: RowSpec[], size: number) {
  const client = useQueryClient()
  return useQueries({
    queries: specs.map((spec) => ({
      ...rowSetQuery(client, databaseId, spec, size),
      placeholderData: (prev: RowSet | undefined) => prev,
    })),
  })
}

export const groupSpec = (spec: RowSpec, config: ViewConfig, key: string | null): RowSpec => ({
  ...spec,
  group: { field: config.groupBy!, mode: config.groupMode, key },
})

/** Values a row gets when it is added to a group or dropped onto it. */
export function groupChange(
  prop: Property | null,
  key: string | null,
  previous?: string | null,
): ChangeProperties | null {
  if (!prop) return null
  const id = prop.id
  switch (prop.type) {
    case 'select':
    case 'status':
      return { set: { [id]: key } }
    case 'multi_select':
    case 'person':
    case 'relation':
      return {
        add: key ? { [id]: [key] } : {},
        remove: previous && previous !== key ? { [id]: [previous] } : {},
      }
    case 'checkbox':
      return { set: { [id]: key === 'true' } }
    case 'date':
      return { set: { [id]: key ? { start: key, end: null } : null } }
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      return { set: { [id]: key } }
    case 'number':
      return { set: { [id]: key === null ? null : Number(key) } }
    default:
      return null
  }
}

/** Whether rows can be moved into a group by dragging: the value must be writable and not a status group. */
export function canMoveBetweenGroups(prop: Property | null, mode: ViewConfig['groupMode']): boolean {
  if (!prop) return false
  if (prop.type === 'status' && mode === 'group') return false
  if (prop.type === 'date' && mode !== 'day') return false
  return ['select', 'status', 'multi_select', 'person', 'relation', 'checkbox', 'date', 'text', 'number'].includes(
    prop.type,
  )
}

export function groupColor(prop: Property | null, key: string | null, mode: ViewConfig['groupMode']): Color {
  if (!prop || key === null) return 'default'
  if (prop.type === 'status' && mode === 'group')
    return key === 'done' ? 'green' : key === 'in_progress' ? 'blue' : 'gray'
  return optionsOf(prop).find((o) => o.id === key)?.color ?? 'default'
}

function bucketLabel(key: string, mode: ViewConfig['groupMode'], language: string): string {
  const date = toDate(key.slice(0, 10))
  if (mode === 'year') return String(date.getFullYear())
  if (mode === 'month') return new Intl.DateTimeFormat(language, { month: 'long', year: 'numeric' }).format(date)
  if (mode === 'week') {
    const end = toDate(addDays(key.slice(0, 10), 6))
    const f = new Intl.DateTimeFormat(language, { day: 'numeric', month: 'short' })
    return `${f.format(date)} – ${f.format(end)} ${end.getFullYear()}`
  }
  return new Intl.DateTimeFormat(language, { dateStyle: 'medium' }).format(date)
}

/** The name of a group: an option, a person, a page, a date bucket or a plain value. */
export function GroupLabel({
  database,
  config,
  groupKey,
  refs,
}: {
  database: Database
  config: ViewConfig
  groupKey: string | null
  refs: Refs
}) {
  const { t, i18n } = useTranslation()
  const prop = config.groupBy ? fieldProp(database, config.groupBy) : null
  const empty = (
    <span className="tp-group-empty">
      {prop ? t('databases.group.noValue', { name: prop.name }) : t('databases.group.empty')}
    </span>
  )
  if (groupKey === null) return empty
  if (!prop) return <span className="tp-group-text">{groupKey}</span>
  switch (prop.type) {
    case 'select':
    case 'multi_select': {
      const option = optionsOf(prop).find((o) => o.id === groupKey)
      return option ? <OptionPill name={option.name} color={option.color} /> : empty
    }
    case 'status': {
      if (config.groupMode === 'group')
        return <StatusPill name={t(`databases.statusGroup.${groupKey}`)} color={groupColor(prop, groupKey, 'group')} />
      const option = optionsOf(prop).find((o) => o.id === groupKey)
      return option ? <StatusPill name={option.name} color={option.color} /> : empty
    }
    case 'person':
    case 'created_by':
    case 'edited_by': {
      const user = refs.users[groupKey]
      return <PersonChip id={groupKey} name={user?.name ?? '…'} avatarUrl={user?.avatarUrl ?? null} />
    }
    case 'relation':
      return <span className="tp-group-text">{refs.pages[groupKey]?.title || t('common.untitled')}</span>
    case 'checkbox':
      return (
        <span className="tp-group-text">
          {groupKey === 'true' ? t('databases.filter.checked') : t('databases.filter.unchecked')}
        </span>
      )
    case 'date':
    case 'created_time':
    case 'edited_time':
      return <span className="tp-group-text">{bucketLabel(groupKey, config.groupMode, i18n.language)}</span>
    case 'number':
      return <span className="tp-group-text">{new Intl.NumberFormat(i18n.language).format(Number(groupKey))}</span>
    default:
      return <span className="tp-group-text">{groupKey}</span>
  }
}

/**
 * People and pages named by group keys: loaded with a one-row query per group, because the summary only has ids.
 * Only for groupings by person or relation.
 */
export function useGroupRefs(database: Database, config: ViewConfig, spec: RowSpec, groups: GroupInfo[]): Refs {
  const prop = config.groupBy ? fieldProp(database, config.groupBy) : null
  const needs = Boolean(prop && ['person', 'relation', 'created_by', 'edited_by'].includes(prop.type))
  const sets = useRowSets(
    database.id,
    needs ? groups.filter((g) => g.key).map((g) => groupSpec(spec, config, g.key)) : [],
    1,
  )
  const updated = sets.map((s) => s.dataUpdatedAt).join(',')
  // The array of results changes on every render; their update times say when the data changed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: tracked by `updated`
  return useMemo(() => {
    const refs: Refs = { pages: {}, users: {}, files: {} }
    for (const set of sets) {
      if (!set.data) continue
      Object.assign(refs.pages, set.data.refs.pages)
      Object.assign(refs.users, set.data.refs.users)
    }
    return refs
  }, [updated])
}
