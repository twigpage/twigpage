import {
  ActionIcon,
  Button,
  Group,
  Menu,
  Popover,
  SegmentedControl,
  Select,
  Stack,
  Text,
  UnstyledButton,
} from '@mantine/core'
import type { Database, Filter, FilterCondition, FilterGroup, FilterOperator, Property } from '@twigpage/schema/api'
import type { TFunction } from 'i18next'
import { ChevronDown, ListTree, Plus, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  asChips,
  asGroup,
  changeOperator,
  defaultCondition,
  fromChips,
  needsValue,
  operatorsFor,
  tidy,
  updateAt,
  valueInput,
} from '../model/filters.ts'
import { optionsOf } from '../model/values.ts'
import { PropertyIcon } from '../properties/icons.tsx'
import { FilterValue, knownNames } from './FilterValue.tsx'

const portal = { withinPortal: true, zIndex: 420 }

export const fieldProp = (database: Database, field: string): Property | null =>
  field === 'title' ? null : (database.properties.find((p) => p.id === field) ?? null)

/** Fields that can be filtered, title first. */
export function filterFields(database: Database) {
  return [
    { id: 'title', name: null as string | null, type: 'title' as const },
    ...database.properties.map((p) => ({ id: p.id, name: p.name, type: p.type })),
  ]
}

export function FieldPicker({
  database,
  onPick,
  children,
  exclude = [],
}: {
  database: Database
  onPick(field: string): void
  children: React.ReactNode
  exclude?: string[]
}) {
  const { t } = useTranslation()
  return (
    <Menu position="bottom-start" withinPortal zIndex={420} width={240}>
      <Menu.Target>{children}</Menu.Target>
      <Menu.Dropdown className="tp-field-menu">
        {filterFields(database)
          .filter((f) => !exclude.includes(f.id))
          .map((field) => (
            <Menu.Item key={field.id} leftSection={<PropertyIcon type={field.type} />} onClick={() => onPick(field.id)}>
              {field.name ?? t('databases.title')}
            </Menu.Item>
          ))}
      </Menu.Dropdown>
    </Menu>
  )
}

function OperatorSelect({
  prop,
  value,
  onChange,
  autoFocus,
}: {
  prop: Property | null
  value: FilterOperator
  onChange(op: FilterOperator): void
  autoFocus?: boolean
}) {
  const { t } = useTranslation()
  return (
    <Select
      size="xs"
      aria-label={t('databases.filter.operator')}
      data={operatorsFor(prop).map((op) => ({ value: op, label: t(`databases.operator.${op}`) }))}
      value={value}
      allowDeselect={false}
      onChange={(v) => v && onChange(v as FilterOperator)}
      comboboxProps={portal}
      w={170}
      data-autofocus={autoFocus || undefined}
      data-testid="filter-operator"
    />
  )
}

/** Short text of a condition for its chip: "Status: Done, Doing". */
export function conditionSummary(condition: FilterCondition, prop: Property | null, t: TFunction) {
  const op = t(`databases.operator.${condition.operator}`)
  if (!needsValue(condition.operator)) return op
  const input = valueInput(prop, condition.operator)
  const values = Array.isArray(condition.value) ? condition.value : condition.value === null ? [] : [condition.value]
  if (values.length === 0) return op
  const names = values.map((v) => {
    if (typeof v === 'boolean') return v ? t('databases.filter.checked') : t('databases.filter.unchecked')
    if (typeof v === 'number') return String(v)
    if (input === 'groups') return t(`databases.statusGroup.${v}`)
    if (v === 'me') return t('databases.filter.me')
    const option = prop ? optionsOf(prop).find((o) => o.id === v) : undefined
    if (option) return option.name
    if (input === 'range') return t(`databases.dateRange.${v}`)
    if (input === 'date' && !/^\d{4}/.test(v)) return t(`databases.relativeDate.${v}`)
    return knownNames.get(v) ?? v
  })
  const shown = names.slice(0, 2).join(', ') + (names.length > 2 ? ` +${names.length - 2}` : '')
  return `${op} ${shown}`
}

const fieldName = (t: TFunction, database: Database, field: string): string =>
  field === 'title' ? t('databases.title') : (fieldProp(database, field)?.name ?? t('databases.filter.deletedProperty'))

function ConditionEditor({
  database,
  condition,
  onChange,
  onRemove,
  withField,
}: {
  database: Database
  condition: FilterCondition
  onChange(next: FilterCondition): void
  onRemove(): void
  withField: boolean
}) {
  const { t } = useTranslation()
  const prop = fieldProp(database, condition.field)
  return (
    <Group gap={6} wrap="wrap" align="flex-start" className="tp-filter-condition" data-testid="filter-condition">
      {withField && (
        <Select
          size="xs"
          w={150}
          aria-label={t('databases.filter.field')}
          data={filterFields(database).map((f) => ({ value: f.id, label: f.name ?? t('databases.title') }))}
          value={condition.field}
          allowDeselect={false}
          searchable
          onChange={(field) => field && onChange(defaultCondition(field, fieldProp(database, field)))}
          comboboxProps={portal}
          data-testid="filter-field"
        />
      )}
      <OperatorSelect
        prop={prop}
        value={condition.operator}
        onChange={(op) => onChange(changeOperator(condition, prop, op))}
      />
      <div className="tp-filter-value">
        <FilterValue condition={condition} prop={prop} onChange={(value) => onChange({ ...condition, value })} />
      </div>
      <ActionIcon
        variant="subtle"
        color="gray"
        size="md"
        aria-label={`${t('databases.filter.remove')}: ${fieldName(t, database, condition.field)}`}
        onClick={onRemove}
      >
        <Trash2 size={14} />
      </ActionIcon>
    </Group>
  )
}

/** One chip per condition, for the common case of conditions joined by "and". */
export function FilterChips({
  database,
  filter,
  onChange,
  openField,
  onOpened,
  readOnly,
}: {
  database: Database
  filter: Filter | null
  onChange(filter: Filter | null): void
  /** A chip for this field was just added and opens at once. */
  openField: number | null
  onOpened(): void
  readOnly: boolean
}) {
  const { t } = useTranslation()
  const chips = asChips(filter)
  if (chips === null) return <NestedChip database={database} filter={filter} onChange={onChange} readOnly={readOnly} />
  return (
    <>
      {chips.map((condition, index) => (
        <FilterChip
          // biome-ignore lint/suspicious/noArrayIndexKey: conditions have no ids; the position is their identity
          key={index}
          database={database}
          condition={condition}
          initiallyOpen={openField === index}
          onOpened={onOpened}
          onChange={(next) => onChange(fromChips(chips.map((c, i) => (i === index ? next : c))))}
          onRemove={() => onChange(fromChips(chips.filter((_, i) => i !== index)))}
          t={t}
        />
      ))}
    </>
  )
}

function FilterChip({
  database,
  condition,
  initiallyOpen,
  onOpened,
  onChange,
  onRemove,
  t,
}: {
  database: Database
  condition: FilterCondition
  initiallyOpen: boolean
  onOpened(): void
  onChange(next: FilterCondition): void
  onRemove(): void
  t: TFunction
}) {
  const [opened, setOpened] = useState(initiallyOpen)
  const prop = fieldProp(database, condition.field)
  const missing = condition.field !== 'title' && !prop
  const name = fieldName(t, database, condition.field)
  const active =
    !needsValue(condition.operator) ||
    (condition.value !== null &&
      !(Array.isArray(condition.value) && condition.value.length === 0) &&
      condition.value !== '')
  return (
    <Popover
      opened={opened}
      onChange={(o) => {
        setOpened(o)
        if (!o) onOpened()
      }}
      position="bottom-start"
      shadow="md"
      withinPortal
      zIndex={410}
      trapFocus
      returnFocus
    >
      <Popover.Target>
        <UnstyledButton
          className="tp-chip"
          data-active={active || undefined}
          data-missing={missing || undefined}
          onClick={() => setOpened((o) => !o)}
          data-testid="filter-chip"
        >
          {prop ? <PropertyIcon type={prop.type} size={13} /> : <PropertyIcon type="title" size={13} />}
          <span className="tp-chip-name">{name}</span>
          <span className="tp-chip-value">{conditionSummary(condition, prop, t)}</span>
          <ChevronDown size={12} />
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown p="xs" miw={280}>
        <Stack gap={6}>
          <Group justify="space-between" gap="xs">
            <Text fz="xs" fw={600} c="dimmed">
              {name}
            </Text>
            <ActionIcon
              size="sm"
              variant="subtle"
              color="gray"
              aria-label={t('databases.filter.remove')}
              onClick={onRemove}
            >
              <X size={14} />
            </ActionIcon>
          </Group>
          <OperatorSelect
            prop={prop}
            value={condition.operator}
            onChange={(op) => onChange(changeOperator(condition, prop, op))}
            // A text to look for can be typed at once; for everything else the operator comes first.
            autoFocus={valueInput(prop, condition.operator) !== 'text'}
          />
          <FilterValue condition={condition} prop={prop} onChange={(value) => onChange({ ...condition, value })} />
        </Stack>
      </Popover.Dropdown>
    </Popover>
  )
}

/** A filter with "or" or nested groups shows as one chip that opens the nested editor. */
function NestedChip({
  database,
  filter,
  onChange,
  readOnly,
}: {
  database: Database
  filter: Filter | null
  onChange(filter: Filter | null): void
  readOnly: boolean
}) {
  const { t } = useTranslation()
  return (
    <Popover position="bottom-start" shadow="md" withinPortal zIndex={410} trapFocus returnFocus>
      <Popover.Target>
        <UnstyledButton className="tp-chip" data-active data-testid="filter-chip">
          <ListTree size={13} />
          <span className="tp-chip-name">{t('databases.filter.advanced')}</span>
          <ChevronDown size={12} />
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown p="sm" maw="min(720px, 96vw)">
        <NestedFilterEditor database={database} filter={filter} onChange={onChange} readOnly={readOnly} />
      </Popover.Dropdown>
    </Popover>
  )
}

/** The full editor: groups with "and" or "or", nested up to three levels. */
export function NestedFilterEditor({
  database,
  filter,
  onChange,
  readOnly,
}: {
  database: Database
  filter: Filter | null
  onChange(filter: Filter | null): void
  readOnly: boolean
}) {
  const root = asGroup(filter)
  return (
    <div data-testid="nested-filter">
      <GroupEditor
        database={database}
        group={root}
        depth={0}
        readOnly={readOnly}
        onChange={(next) => onChange(next === null ? null : (tidy(next) ?? (next.items.length ? next : null)))}
      />
    </div>
  )
}

function GroupEditor({
  database,
  group,
  depth,
  onChange,
  readOnly,
}: {
  database: Database
  group: FilterGroup
  depth: number
  onChange(next: FilterGroup | null): void
  readOnly: boolean
}) {
  const { t } = useTranslation()
  const setItem = (index: number, next: Filter | null) => onChange(updateAt(group, [index], next))
  return (
    <Stack gap={6} className="tp-filter-group" data-depth={depth}>
      {group.items.map((item, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: conditions have no ids; the position is their identity
        <Group key={index} className="tp-filter-line" gap={6} align="flex-start" wrap="nowrap">
          <div className="tp-filter-join">
            {index === 0 ? (
              <Text fz="xs" c="dimmed">
                {t('databases.filter.where')}
              </Text>
            ) : index === 1 ? (
              <SegmentedControl
                size="xs"
                value={group.kind}
                disabled={readOnly}
                data={[
                  { value: 'and', label: t('databases.filter.and') },
                  { value: 'or', label: t('databases.filter.or') },
                ]}
                onChange={(kind) => onChange({ ...group, kind: kind as 'and' | 'or' })}
                data-testid="filter-join"
              />
            ) : (
              <Text fz="xs" c="dimmed">
                {t(`databases.filter.${group.kind}`)}
              </Text>
            )}
          </div>
          {item.kind === 'condition' ? (
            <ConditionEditor
              database={database}
              condition={item}
              withField
              onChange={(next) => setItem(index, next)}
              onRemove={() => setItem(index, null)}
            />
          ) : (
            <div className="tp-filter-nested">
              <GroupEditor
                database={database}
                group={item}
                depth={depth + 1}
                readOnly={readOnly}
                onChange={(next) => setItem(index, next?.items.length ? next : null)}
              />
            </div>
          )}
        </Group>
      ))}
      <Group gap="xs">
        <Button
          size="compact-xs"
          variant="subtle"
          color="gray"
          leftSection={<Plus size={13} />}
          onClick={() => onChange({ ...group, items: [...group.items, defaultCondition('title', null)] })}
          data-testid="filter-add-condition"
        >
          {t('databases.filter.addCondition')}
        </Button>
        {depth < 2 && (
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            leftSection={<ListTree size={13} />}
            onClick={() =>
              onChange({
                ...group,
                items: [
                  ...group.items,
                  { kind: group.kind === 'and' ? 'or' : 'and', items: [defaultCondition('title', null)] },
                ],
              })
            }
            data-testid="filter-add-group"
          >
            {t('databases.filter.addGroup')}
          </Button>
        )}
      </Group>
    </Stack>
  )
}
