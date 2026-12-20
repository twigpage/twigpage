import {
  Group,
  MultiSelect,
  NumberInput,
  type OptionsFilter,
  SegmentedControl,
  Select,
  Stack,
  TextInput,
} from '@mantine/core'
import { DatePickerInput } from '@mantine/dates'
import { useQuery } from '@tanstack/react-query'
import { DATE_RANGES, type FilterCondition, type Property } from '@twigpage/schema/api'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client.ts'
import { keys } from '../../api/queries.ts'
import { CalendarSettings, useCalendarLabels } from '../../lib/CalendarSettings.tsx'
import { useGone } from '../../lib/gone.ts'
import { useDebounced } from '../../lib/useDebounced.ts'
import { dbApi } from '../api.ts'
import { OptionPill, StatusPill } from '../cells/CellView.tsx'
import { isListInput, valueInput } from '../model/filters.ts'
import { optionsOf } from '../model/values.ts'

/** Names of people and pages seen anywhere, so chosen filter values show names instead of ids. */
export const knownNames = new Map<string, string>()

const RELATIVE = [
  'today',
  'tomorrow',
  'yesterday',
  'start_of_week',
  'end_of_week',
  'start_of_month',
  'end_of_month',
  '-7d',
  '+7d',
  '-1m',
  '+1m',
] as const

const portal = { withinPortal: true, zIndex: 420 }
const keepAll: OptionsFilter = ({ options }) => options

/** The value input of a filter condition, fitting the field and operator. */
export function FilterValue({
  condition,
  prop,
  onChange,
}: {
  condition: FilterCondition
  prop: Property | null
  onChange(value: FilterCondition['value']): void
}) {
  const { t } = useTranslation()
  const labels = useCalendarLabels()
  const input = valueInput(prop, condition.operator)
  const list = isListInput(input, condition.operator)
  const value = condition.value
  const label = t('databases.filter.value')

  switch (input) {
    case 'none':
      return null
    case 'text':
      return <DebouncedText value={typeof value === 'string' ? value : ''} onChange={onChange} label={label} />
    case 'number':
      return (
        <NumberInput
          size="xs"
          aria-label={label}
          placeholder={label}
          value={typeof value === 'number' ? value : ''}
          onChange={(v) => onChange(typeof v === 'number' ? v : null)}
          data-testid="filter-value"
        />
      )
    case 'checkbox':
      return (
        <SegmentedControl
          size="xs"
          value={value === false ? 'false' : 'true'}
          data={[
            { value: 'true', label: t('databases.filter.checked') },
            { value: 'false', label: t('databases.filter.unchecked') },
          ]}
          onChange={(v) => onChange(v === 'true')}
        />
      )
    case 'option':
    case 'options':
    case 'groups': {
      const data =
        input === 'groups'
          ? (['todo', 'in_progress', 'done'] as const).map((g) => ({
              value: g,
              label: t(`databases.statusGroup.${g}`),
            }))
          : prop
            ? optionsOf(prop).map((o) => ({ value: o.id, label: o.name }))
            : []
      const render = ({ option }: { option: { value: string; label: string } }) => {
        const found = prop ? optionsOf(prop).find((o) => o.id === option.value) : undefined
        if (!found) return option.label
        return prop?.type === 'status' ? (
          <StatusPill name={found.name} color={found.color} />
        ) : (
          <OptionPill name={found.name} color={found.color} />
        )
      }
      if (!list)
        return (
          <Select
            size="xs"
            aria-label={label}
            placeholder={label}
            data={data}
            value={typeof value === 'string' ? value : null}
            onChange={(v) => onChange(v)}
            renderOption={render}
            searchable
            comboboxProps={portal}
            data-testid="filter-value"
          />
        )
      return (
        <MultiSelect
          size="xs"
          aria-label={label}
          placeholder={Array.isArray(value) && value.length ? undefined : label}
          data={data}
          value={Array.isArray(value) ? value : []}
          onChange={(v) => onChange(v)}
          renderOption={render}
          searchable
          comboboxProps={portal}
          data-testid="filter-value"
        />
      )
    }
    case 'people':
      return <PeopleValue value={value} list={list} onChange={onChange} />
    case 'relation':
      return (
        <RelationValue
          databaseId={prop?.type === 'relation' ? prop.config.databaseId : ''}
          value={value}
          list={list}
          onChange={onChange}
        />
      )
    case 'range':
      return (
        <Select
          size="xs"
          aria-label={label}
          data={DATE_RANGES.map((r) => ({ value: r, label: t(`databases.dateRange.${r}`) }))}
          value={typeof value === 'string' ? value : 'this_week'}
          allowDeselect={false}
          onChange={(v) => v && onChange(v)}
          comboboxProps={portal}
          data-testid="filter-value"
        />
      )
    case 'date': {
      const text = typeof value === 'string' ? value : 'today'
      const exact = /^\d{4}-\d{2}-\d{2}$/.test(text)
      return (
        <Stack gap={4}>
          <SegmentedControl
            size="xs"
            value={exact ? 'exact' : 'relative'}
            data={[
              { value: 'relative', label: t('databases.filter.relative') },
              { value: 'exact', label: t('databases.filter.exactDate') },
            ]}
            onChange={(mode) => onChange(mode === 'exact' ? new Date().toISOString().slice(0, 10) : 'today')}
          />
          {exact ? (
            <CalendarSettings>
              <DatePickerInput
                size="xs"
                aria-label={label}
                value={text}
                onChange={(v) => v && onChange(String(v))}
                popoverProps={{ withinPortal: true, zIndex: 430 }}
                valueFormat="ll"
                ariaLabels={labels}
                data-testid="filter-value"
              />
            </CalendarSettings>
          ) : (
            <Select
              size="xs"
              aria-label={label}
              data={RELATIVE.map((r) => ({ value: r, label: t(`databases.relativeDate.${r}`) }))}
              value={RELATIVE.includes(text as (typeof RELATIVE)[number]) ? text : 'today'}
              allowDeselect={false}
              onChange={(v) => v && onChange(v)}
              comboboxProps={portal}
              data-testid="filter-value"
            />
          )}
        </Stack>
      )
    }
  }
}

function DebouncedText({ value, onChange, label }: { value: string; onChange(value: string): void; label: string }) {
  const [text, setText] = useState(value)
  const debounced = useDebounced(text, 300)
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the typed text triggers a change
  useEffect(() => {
    if (debounced !== value) onChange(debounced)
  }, [debounced])
  // Closed right after the last letter.
  useGone(() => {
    if (text !== value) onChange(text)
  })
  return (
    <TextInput
      size="xs"
      aria-label={label}
      placeholder={label}
      value={text}
      autoFocus
      data-autofocus
      onChange={(e) => setText(e.currentTarget.value)}
      data-testid="filter-value"
    />
  )
}

function PeopleValue({
  value,
  list,
  onChange,
}: {
  value: FilterCondition['value']
  list: boolean
  onChange(value: FilterCondition['value']): void
}) {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const q = useDebounced(search.trim(), 200)
  const users = useQuery({
    queryKey: keys.people(`u:${q}`),
    queryFn: ({ signal }) => api.users(q, signal),
    staleTime: 30_000,
  })
  for (const user of users.data ?? []) knownNames.set(user.id, user.name)
  const selected = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
  const data = useMemo(() => {
    const entries = new Map<string, string>([['me', t('databases.filter.me')]])
    for (const id of selected) entries.set(id, knownNames.get(id) ?? '…')
    for (const user of users.data ?? []) entries.set(user.id, user.name)
    return [...entries].map(([v, label]) => ({ value: v, label }))
  }, [users.data, selected, t])
  const common = {
    size: 'xs' as const,
    'aria-label': t('databases.filter.value'),
    data,
    searchable: true,
    searchValue: search,
    onSearchChange: setSearch,
    comboboxProps: portal,
    'data-testid': 'filter-value',
    // The server searched already; the list must not be narrowed again by the typed text.
    filter: keepAll,
  }
  if (!list) return <Select {...common} value={selected[0] ?? null} onChange={(v) => onChange(v)} />
  return <MultiSelect {...common} value={selected} onChange={(v) => onChange(v)} />
}

function RelationValue({
  databaseId,
  value,
  list,
  onChange,
}: {
  databaseId: string
  value: FilterCondition['value']
  list: boolean
  onChange(value: FilterCondition['value']): void
}) {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const q = useDebounced(search.trim(), 200)
  const rows = useQuery({
    queryKey: ['database-rows', databaseId, 'search', q],
    queryFn: ({ signal }) => dbApi.query(databaseId, { search: q || undefined, limit: 30, timeZone: 'UTC' }, signal),
    enabled: Boolean(databaseId),
    staleTime: 10_000,
  })
  for (const row of rows.data?.rows ?? []) knownNames.set(row.id, row.title || t('common.untitled'))
  const selected = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
  const data = useMemo(() => {
    const entries = new Map<string, string>()
    for (const id of selected) entries.set(id, knownNames.get(id) ?? '…')
    for (const row of rows.data?.rows ?? []) entries.set(row.id, row.title || t('common.untitled'))
    return [...entries].map(([v, label]) => ({ value: v, label }))
  }, [rows.data, selected, t])
  const common = {
    size: 'xs' as const,
    'aria-label': t('databases.filter.value'),
    data,
    searchable: true,
    searchValue: search,
    onSearchChange: setSearch,
    comboboxProps: portal,
    'data-testid': 'filter-value',
    // The server searched already; the list must not be narrowed again by the typed text.
    filter: keepAll,
  }
  return (
    <Group gap={4} wrap="nowrap">
      {list ? (
        <MultiSelect {...common} value={selected} onChange={(v) => onChange(v)} />
      ) : (
        <Select {...common} value={selected[0] ?? null} onChange={(v) => onChange(v)} />
      )}
    </Group>
  )
}
