import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import {
  ActionIcon,
  Alert,
  Button,
  Checkbox,
  Combobox,
  Group,
  Menu,
  NumberInput,
  Select,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
  useCombobox,
} from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { useQuery } from '@tanstack/react-query'
import {
  COLORS,
  type Color,
  type ConversionPreview,
  type CreateProperty,
  type Property,
  type PropertyDefinition,
  type PropertyType,
  ROLLUP_FUNCTIONS,
  type SelectOption,
  STATUS_GROUPS,
  type StatusGroup,
  type StatusOption,
  type View,
} from '@twigpage/schema/api'
import { AlertTriangle, GripVertical, Plus, Trash2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client.ts'
import { i18next } from '../../i18n/index.ts'
import { ChangedMeanwhile } from '../../lib/ChangedMeanwhile.tsx'
import { Modal } from '../../lib/Modal.tsx'
import { notifySuccess } from '../../lib/notify.ts'
import { PageIcon } from '../../lib/PageIcon.tsx'
import { rebaseFields, sameValue } from '../../lib/rebase.ts'
import { useDebounced } from '../../lib/useDebounced.ts'
import { type HowToMerge, useFormDraft } from '../../lib/useFormDraft.ts'
import { PHONE_QUERY } from '../../shell/Layout.tsx'
import { usePropertyActions } from '../actions.ts'
import { dbApi } from '../api.ts'
import { OptionPill } from '../cells/CellView.tsx'
import { useDb } from '../context.tsx'
import { useDatabase } from '../data.ts'
import { lostOptions, rebaseDefinition } from '../model/definition.ts'
import { definitionOf, newOptionId } from '../model/values.ts'
import { CREATABLE_TYPES, PropertyIcon } from './icons.tsx'

export type PropertyDialogTarget =
  { mode: 'create'; view?: View; after?: string; type?: PropertyType } | { mode: 'edit'; prop: Property }

/** A sensible starting configuration for each type. */
export function defaultDefinition(type: PropertyType, databaseId: string): PropertyDefinition {
  switch (type) {
    case 'number':
      return { type, config: { format: 'plain', decimals: null } }
    case 'select':
    case 'multi_select':
      return { type, config: { options: [] } }
    case 'status':
      return {
        type,
        config: {
          options: [
            { id: newOptionId(), name: i18next.t('databases.status.notStarted'), color: 'gray', group: 'todo' },
            { id: newOptionId(), name: i18next.t('databases.status.inProgress'), color: 'blue', group: 'in_progress' },
            { id: newOptionId(), name: i18next.t('databases.status.done'), color: 'green', group: 'done' },
          ],
          defaultOptionId: null,
        },
      }
    case 'date':
      return { type, config: { withTime: false, withEnd: false } }
    case 'person':
      return { type, config: { single: false, notify: true } }
    case 'relation':
      return { type, config: { databaseId, inverseId: null, single: false, role: null } }
    case 'rollup':
      return { type, config: { relationId: '', propertyId: 'title', function: 'count' } }
    case 'unique_id':
      return { type, config: { prefix: '' } }
    default:
      return { type, config: {} } as PropertyDefinition
  }
}

export function PropertyDialog({ target, onClose }: { target: PropertyDialogTarget | null; onClose(): void }) {
  const { t } = useTranslation()
  const isPhone = useMediaQuery(PHONE_QUERY)
  return (
    <Modal
      opened={target !== null}
      onClose={onClose}
      title={target?.mode === 'edit' ? t('databases.property.editTitle') : t('databases.property.addTitle')}
      size="lg"
      fullScreen={isPhone}
      data-testid="property-dialog"
    >
      {target && (
        <PropertyForm key={target.mode === 'edit' ? target.prop.id : 'new'} target={target} onClose={onClose} />
      )}
    </Modal>
  )
}

const propertyFields = (prop: Property) => ({
  name: prop.name,
  description: prop.description ?? '',
  internal: prop.internal,
  definition: definitionOf(prop),
})
type PropertyFields = ReturnType<typeof propertyFields>

const merging: HowToMerge<PropertyFields> = {
  rebase: (before, mine, now) => ({
    ...rebaseFields(before, mine, now),
    definition: rebaseDefinition(before.definition, mine.definition, now.definition),
  }),
  lost: (before, mine, result) => lostOptions(before.definition, mine.definition, result.definition),
}

/** What somebody has typed here. The name comes first, so that it is clear what the other texts belong to. */
const typedTexts = (before: PropertyFields, mine: PropertyFields): string =>
  [
    mine.name.trim(),
    ...(mine.description === before.description ? [] : [mine.description.trim()]),
    ...lostOptions(before.definition, mine.definition, { type: 'text', config: {} }),
  ]
    .filter(Boolean)
    .join('\n')

function PropertyForm({ target, onClose }: { target: PropertyDialogTarget; onClose(): void }) {
  const { t } = useTranslation()
  const { database } = useDb()
  const actions = usePropertyActions(database.id)
  /** What the server has. Null as long as a new property is not created. */
  const [original, setOriginal] = useState(target.mode === 'edit' ? target.prop : null)
  const draft = useFormDraft<PropertyFields>(() => {
    if (target.mode === 'edit') return propertyFields(target.prop)
    const definition = defaultDefinition(target.type ?? 'text', database.id)
    return { name: '', description: '', internal: false, definition }
  }, merging)
  const { base, form, set, open } = draft
  const { name, description, internal, definition } = form
  const setDefinition = (next: PropertyDefinition) => set({ definition: next })
  const [inverseName, setInverseName] = useState('')
  const [twoWay, setTwoWay] = useState(false)
  const [confirmLoss, setConfirmLoss] = useState(false)
  const [saving, setSaving] = useState(false)

  const typeChanged = original !== null && original.type !== definition.type
  const definitionChanged = original !== null && !sameValue(base.definition, definition)
  const debouncedDefinition = useDebounced(definition, 300)
  const preview = useQuery({
    queryKey: ['database-preview', database.id, original?.id, debouncedDefinition],
    queryFn: () => dbApi.previewConversion(database.id, original!.id, debouncedDefinition),
    enabled: definitionChanged && original !== null && valid(debouncedDefinition),
    retry: false,
  })
  const lost = preview.data?.lost ?? 0

  const changeType = (type: PropertyType) => {
    if (original && type === original.type) setDefinition(base.definition)
    else setDefinition(convertDefinition(definition, type, database.id))
    setConfirmLoss(false)
  }

  /** Somebody else has changed the property. Says whether there still is a dialog to show that. */
  const overtake = (now: Property): boolean => {
    if (!open.current) return false
    draft.overtake(propertyFields(now))
    setOriginal(now)
    setConfirmLoss(false)
    return true
  }

  const done = (prop: Property) => {
    const complete = draft.saved(form, propertyFields(prop))
    // The person may have closed this dialog and opened the next one meanwhile.
    if (!open.current) return
    if (complete) return onClose()
    setOriginal(prop)
    setConfirmLoss(false)
    notifySuccess(t('common.savedNotAll'))
  }

  const save = async () => {
    if (!name.trim() || !valid(definition) || saving) return
    setSaving(true)
    /** The texts go into the message only if the dialog is not there any more. */
    const typed = () => (open.current ? undefined : typedTexts(base, form))
    if (target.mode === 'create' && !original) {
      const input = {
        ...definition,
        name: name.trim(),
        description: description.trim() || null,
        internal,
        ...(definition.type === 'relation' && twoWay && inverseName.trim() ? { inverseName: inverseName.trim() } : {}),
      } as CreateProperty
      const at = target.after ? { after: target.after } : undefined
      const prop = await actions.create(input, target.view, at, typed)
      setSaving(false)
      if (prop) done(prop)
      return
    }
    const change = {
      ...(name.trim() !== original!.name ? { name: name.trim() } : {}),
      ...((description.trim() || null) !== original!.description ? { description: description.trim() || null } : {}),
      ...(internal !== original!.internal ? { internal } : {}),
      ...(definitionChanged
        ? { definition, before: base.definition, confirmLoss: lost > 0 ? confirmLoss : false }
        : {}),
    }
    const prop = await actions.update(original!.id, change, { onStale: overtake, text: typed })
    setSaving(false)
    if (prop) done(prop)
  }

  const readOnlyType = original !== null && ['rollup', 'relation'].includes(original.type) && typeChanged
  return (
    <Stack gap="md">
      <Group grow align="flex-start" gap="sm">
        <TextInput
          label={t('databases.property.name')}
          value={name}
          data-autofocus
          required
          maxLength={200}
          onChange={(e) => set({ name: e.currentTarget.value })}
          data-testid="property-name"
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save()
          }}
        />
        <Select
          label={t('databases.property.type')}
          value={definition.type}
          allowDeselect={false}
          searchable
          data={CREATABLE_TYPES.map((type) => ({ value: type, label: t(`databases.types.${type}`) }))}
          renderOption={({ option }) => (
            <Group gap="xs" wrap="nowrap">
              <PropertyIcon type={option.value as PropertyType} />
              <span>{option.label}</span>
            </Group>
          )}
          leftSection={<PropertyIcon type={definition.type} />}
          onChange={(value) => value && changeType(value as PropertyType)}
          data-testid="property-type"
          comboboxProps={{ withinPortal: true, zIndex: 400 }}
        />
      </Group>
      <Settings definition={definition} onChange={setDefinition} original={original} />
      {!original && definition.type === 'relation' && (
        <Stack gap={6}>
          <Switch
            label={t('databases.property.twoWay')}
            description={t('databases.property.twoWayHelp')}
            checked={twoWay}
            disabled={saving}
            onChange={(e) => setTwoWay(e.currentTarget.checked)}
          />
          {twoWay && (
            <TextInput
              label={t('databases.property.inverseName')}
              value={inverseName}
              disabled={saving}
              onChange={(e) => setInverseName(e.currentTarget.value)}
              placeholder={database.title || t('common.untitled')}
            />
          )}
        </Stack>
      )}
      <Textarea
        label={t('databases.property.description')}
        value={description}
        autosize
        minRows={1}
        maxRows={4}
        maxLength={2000}
        onChange={(e) => set({ description: e.currentTarget.value })}
      />
      <Switch
        label={t('databases.property.internal')}
        description={t('databases.property.internalHelp')}
        checked={internal}
        onChange={(e) => set({ internal: e.currentTarget.checked })}
      />
      {draft.overtaken && <ChangedMeanwhile own={!sameValue(base, form)} lost={draft.lost} />}
      {definitionChanged && (
        <ConversionNotice preview={preview.data} loading={preview.isFetching} error={preview.isError} />
      )}
      {definitionChanged && lost > 0 && (
        <Checkbox
          label={t('databases.property.confirmLoss', { count: lost })}
          checked={confirmLoss}
          onChange={(e) => setConfirmLoss(e.currentTarget.checked)}
          data-testid="confirm-loss"
        />
      )}
      {readOnlyType && (
        <Text fz="xs" c="dimmed">
          {t('databases.property.relationTypeChange')}
        </Text>
      )}
      <Group justify="flex-end" gap="sm">
        <Button variant="default" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button
          onClick={() => void save()}
          loading={saving}
          disabled={
            !name.trim() || !valid(definition) || (definitionChanged && lost > 0 && !confirmLoss) || preview.isFetching
          }
          data-testid="property-save"
        >
          {original ? t('common.save') : t('common.create')}
        </Button>
      </Group>
    </Stack>
  )
}

function valid(definition: PropertyDefinition): boolean {
  if (definition.type === 'rollup') return Boolean(definition.config.relationId)
  if (definition.type === 'status') return definition.config.options.length > 0
  if (definition.type === 'relation') return Boolean(definition.config.databaseId)
  return true
}

/** Keeps options when switching between select, multi-select and status. */
function convertDefinition(current: PropertyDefinition, type: PropertyType, databaseId: string): PropertyDefinition {
  const options: SelectOption[] =
    current.type === 'select' || current.type === 'multi_select' || current.type === 'status'
      ? current.config.options.map(({ id, name, color }) => ({ id, name, color }))
      : []
  if ((type === 'select' || type === 'multi_select') && options.length) return { type, config: { options } }
  if (type === 'status' && options.length)
    return {
      type,
      config: {
        options: options.map((o, i) => ({
          ...o,
          group: i === options.length - 1 && options.length > 1 ? 'done' : 'todo',
        })),
        defaultOptionId: null,
      },
    }
  return defaultDefinition(type, databaseId)
}

function ConversionNotice({
  preview,
  loading,
  error,
}: {
  preview?: ConversionPreview
  loading: boolean
  error: boolean
}) {
  const { t } = useTranslation()
  if (error)
    return (
      <Alert color="red" variant="light">
        {t('databases.property.previewFailed')}
      </Alert>
    )
  if (!preview || loading)
    return (
      <Text fz="sm" c="dimmed">
        {t('databases.property.previewing')}
      </Text>
    )
  if (preview.lost === 0)
    return (
      <Alert variant="light" color="green" data-testid="conversion-preview">
        {t('databases.property.noLoss', { count: preview.converted })}
      </Alert>
    )
  return (
    <Alert variant="light" color="orange" icon={<AlertTriangle size={18} />} data-testid="conversion-preview">
      <Text fz="sm" fw={600}>
        {t('databases.property.loss', { lost: preview.lost, rows: preview.rows })}
      </Text>
      <Text fz="xs" mt={4}>
        {t('databases.property.lossKept')}
      </Text>
      {preview.examples.length > 0 && (
        <ul className="tp-loss-examples">
          {preview.examples.map((example) => (
            <li key={example.pageId}>
              <b>{example.title || t('common.untitled')}</b>: {example.value}
            </li>
          ))}
        </ul>
      )}
    </Alert>
  )
}

function Settings({
  definition,
  onChange,
  original,
}: {
  definition: PropertyDefinition
  onChange(next: PropertyDefinition): void
  original: Property | null
}) {
  const { t } = useTranslation()
  const { database } = useDb()
  switch (definition.type) {
    case 'number':
      return (
        <Group grow gap="sm">
          <Select
            label={t('databases.property.numberFormat')}
            value={definition.config.format}
            allowDeselect={false}
            data={(['plain', 'integer', 'percent', 'euro', 'dollar', 'pound', 'bytes'] as const).map((f) => ({
              value: f,
              label: t(`databases.numberFormat.${f}`),
            }))}
            onChange={(v) =>
              v &&
              onChange({
                ...definition,
                config: { ...definition.config, format: v as typeof definition.config.format },
              })
            }
            comboboxProps={{ zIndex: 400 }}
          />
          <NumberInput
            label={t('databases.property.decimals')}
            placeholder={t('databases.property.decimalsAuto')}
            min={0}
            max={10}
            value={definition.config.decimals ?? ''}
            onChange={(v) =>
              onChange({ ...definition, config: { ...definition.config, decimals: typeof v === 'number' ? v : null } })
            }
          />
        </Group>
      )
    case 'select':
    case 'multi_select':
      return (
        <OptionsSettings
          options={definition.config.options}
          onChange={(options) => onChange({ ...definition, config: { options } } as PropertyDefinition)}
        />
      )
    case 'status':
      return <StatusSettings definition={definition} onChange={onChange} />
    case 'date':
      return (
        <Group gap="lg">
          <Switch
            label={t('databases.date.includeTime')}
            checked={definition.config.withTime}
            onChange={(e) =>
              onChange({ ...definition, config: { ...definition.config, withTime: e.currentTarget.checked } })
            }
          />
          <Switch
            label={t('databases.date.endDate')}
            checked={definition.config.withEnd}
            onChange={(e) =>
              onChange({ ...definition, config: { ...definition.config, withEnd: e.currentTarget.checked } })
            }
          />
        </Group>
      )
    case 'person':
      return (
        <Group gap="lg">
          <Switch
            label={t('databases.property.singlePerson')}
            checked={definition.config.single}
            onChange={(e) =>
              onChange({ ...definition, config: { ...definition.config, single: e.currentTarget.checked } })
            }
          />
          <Switch
            label={t('databases.property.notify')}
            checked={definition.config.notify}
            onChange={(e) =>
              onChange({ ...definition, config: { ...definition.config, notify: e.currentTarget.checked } })
            }
          />
        </Group>
      )
    case 'relation':
      return (
        <Stack gap="sm">
          <DatabaseChooser
            value={definition.config.databaseId}
            disabled={original?.type === 'relation'}
            onChange={(id) => onChange({ ...definition, config: { ...definition.config, databaseId: id } })}
          />
          <Switch
            label={t('databases.property.singleRelation')}
            checked={definition.config.single}
            onChange={(e) =>
              onChange({ ...definition, config: { ...definition.config, single: e.currentTarget.checked } })
            }
          />
          {definition.config.databaseId === database.id && (
            <Select
              label={t('databases.property.role')}
              value={definition.config.role ?? 'none'}
              allowDeselect={false}
              data={(['none', 'parent', 'children', 'blocked_by', 'blocking'] as const).map((r) => ({
                value: r,
                label: t(`databases.relationRole.${r}`),
              }))}
              onChange={(v) =>
                onChange({
                  ...definition,
                  config: { ...definition.config, role: v === 'none' || !v ? null : (v as 'parent') },
                })
              }
              comboboxProps={{ zIndex: 400 }}
            />
          )}
          {original?.type === 'relation' && original.config.inverseId && (
            <Text fz="xs" c="dimmed">
              {t('databases.property.twoWayExisting')}
            </Text>
          )}
        </Stack>
      )
    case 'rollup':
      return <RollupSettings definition={definition} onChange={onChange} />
    case 'unique_id':
      return (
        <TextInput
          label={t('databases.property.prefix')}
          value={definition.config.prefix}
          maxLength={10}
          placeholder="TASK-"
          onChange={(e) => onChange({ ...definition, config: { prefix: e.currentTarget.value } })}
        />
      )
    default:
      return null
  }
}

function DatabaseChooser({
  value,
  disabled,
  onChange,
}: {
  value: string
  disabled: boolean
  onChange(id: string): void
}) {
  const { t } = useTranslation()
  const { database } = useDb()
  const [query, setQuery] = useState('')
  const q = useDebounced(query.trim(), 200)
  const combobox = useCombobox()
  const hits = useQuery({
    queryKey: ['database-chooser', q],
    queryFn: ({ signal }) => api.searchTitles(q, 20, signal),
    enabled: combobox.dropdownOpened,
  })
  const current = useDatabase(value)
  const choices = useMemo(() => {
    const found = (hits.data ?? []).filter((h) => h.kind === 'database' && h.id !== database.id)
    return [{ id: database.id, title: t('databases.property.thisDatabase'), icon: database.icon }, ...found]
  }, [hits.data, database, t])
  const label =
    value === database.id ? t('databases.property.thisDatabase') : current.data?.title || t('common.untitled')
  return (
    <Combobox
      store={combobox}
      withinPortal
      zIndex={400}
      onOptionSubmit={(id) => {
        onChange(id)
        combobox.closeDropdown()
        setQuery('')
      }}
    >
      <Combobox.Target>
        <TextInput
          label={t('databases.property.relatedDatabase')}
          value={combobox.dropdownOpened ? query : label}
          disabled={disabled}
          placeholder={t('databases.property.searchDatabases')}
          onFocus={() => combobox.openDropdown()}
          onBlur={() => combobox.closeDropdown()}
          onChange={(e) => {
            setQuery(e.currentTarget.value)
            combobox.openDropdown()
          }}
          data-testid="relation-database"
        />
      </Combobox.Target>
      <Combobox.Dropdown>
        <Combobox.Options mah={240} style={{ overflowY: 'auto' }}>
          {choices.map((choice) => (
            <Combobox.Option key={choice.id} value={choice.id}>
              <Group gap="xs" wrap="nowrap">
                <PageIcon icon={choice.icon} kind="database" size={15} />
                <Text fz="sm">{choice.title || t('common.untitled')}</Text>
              </Group>
            </Combobox.Option>
          ))}
        </Combobox.Options>
      </Combobox.Dropdown>
    </Combobox>
  )
}

function RollupSettings({
  definition,
  onChange,
}: {
  definition: Extract<PropertyDefinition, { type: 'rollup' }>
  onChange(next: PropertyDefinition): void
}) {
  const { t } = useTranslation()
  const { database } = useDb()
  const relations = database.properties.filter((p) => p.type === 'relation')
  const relation = relations.find((p) => p.id === definition.config.relationId)
  const targetId = relation?.type === 'relation' ? relation.config.databaseId : ''
  const target = useQuery({
    queryKey: ['databases', targetId],
    queryFn: () => dbApi.database(targetId),
    enabled: Boolean(targetId),
  })
  const set = (config: Partial<typeof definition.config>) =>
    onChange({ ...definition, config: { ...definition.config, ...config } })
  if (relations.length === 0)
    return (
      <Text fz="sm" c="dimmed">
        {t('databases.property.rollupNeedsRelation')}
      </Text>
    )
  return (
    <Group grow gap="sm" align="flex-start">
      <Select
        label={t('databases.property.rollupRelation')}
        value={definition.config.relationId || null}
        data={relations.map((p) => ({ value: p.id, label: p.name }))}
        onChange={(v) => v && set({ relationId: v, propertyId: 'title' })}
        comboboxProps={{ zIndex: 400 }}
        data-testid="rollup-relation"
      />
      <Select
        label={t('databases.property.rollupProperty')}
        value={definition.config.propertyId}
        disabled={!target.data}
        data={[
          { value: 'title', label: t('databases.title') },
          ...(target.data?.properties ?? [])
            .filter((p) => p.type !== 'rollup')
            .map((p) => ({ value: p.id, label: p.name })),
        ]}
        onChange={(v) => v && set({ propertyId: v })}
        comboboxProps={{ zIndex: 400 }}
      />
      <Select
        label={t('databases.property.rollupFunction')}
        value={definition.config.function}
        allowDeselect={false}
        data={ROLLUP_FUNCTIONS.map((f) => ({ value: f, label: t(`databases.rollup.${f}`) }))}
        onChange={(v) => v && set({ function: v as typeof definition.config.function })}
        comboboxProps={{ zIndex: 400 }}
      />
    </Group>
  )
}

// Options --------------------------------------------------------------------------------------------------------------

function ColorMenu({ color, of, onChange }: { color: Color; of: string; onChange(color: Color): void }) {
  const { t } = useTranslation()
  return (
    <Menu position="bottom-start" withinPortal zIndex={420}>
      <Menu.Target>
        <button
          type="button"
          className="tp-color-dot"
          data-color={color}
          aria-label={`${t('databases.property.color')}: ${of}`}
        />
      </Menu.Target>
      <Menu.Dropdown>
        {COLORS.map((c) => (
          <Menu.Item key={c} onClick={() => onChange(c)} leftSection={<span className="tp-color-dot" data-color={c} />}>
            {t(`databases.colors.${c}`)}
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  )
}

function SortableOption({
  option,
  onChange,
  onRemove,
  extra,
}: {
  option: SelectOption
  onChange(option: SelectOption): void
  onRemove(): void
  extra?: React.ReactNode
}) {
  const { t } = useTranslation()
  const sortable = useSortable({ id: option.id })
  return (
    <div
      ref={sortable.setNodeRef}
      className="tp-option-setting"
      style={{ transform: CSS.Transform.toString(sortable.transform), transition: sortable.transition }}
      data-dragging={sortable.isDragging || undefined}
    >
      <ActionIcon
        variant="subtle"
        color="gray"
        size="sm"
        aria-label={`${t('databases.property.reorder')}: ${option.name}`}
        {...sortable.attributes}
        {...sortable.listeners}
      >
        <GripVertical size={14} />
      </ActionIcon>
      <ColorMenu color={option.color} of={option.name} onChange={(color) => onChange({ ...option, color })} />
      <TextInput
        size="xs"
        variant="unstyled"
        className="tp-option-name"
        value={option.name}
        aria-label={t('databases.property.optionName')}
        onChange={(e) => onChange({ ...option, name: e.currentTarget.value })}
      />
      {extra}
      <ActionIcon
        variant="subtle"
        color="gray"
        size="sm"
        aria-label={`${t('common.remove')}: ${option.name}`}
        onClick={onRemove}
      >
        <Trash2 size={14} />
      </ActionIcon>
    </div>
  )
}

function useOptionSensors() {
  return useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
}

function OptionsSettings({ options, onChange }: { options: SelectOption[]; onChange(options: SelectOption[]): void }) {
  const { t } = useTranslation()
  const sensors = useOptionSensors()
  const [name, setName] = useState('')
  const add = () => {
    const trimmed = name.trim()
    if (!trimmed || options.some((o) => o.name.toLowerCase() === trimmed.toLowerCase())) return
    onChange([
      ...options,
      { id: newOptionId(), name: trimmed, color: COLORS[(options.length % (COLORS.length - 1)) + 1]! },
    ])
    setName('')
  }
  const onDragEnd = (event: DragEndEvent) => {
    const from = options.findIndex((o) => o.id === event.active.id)
    const to = options.findIndex((o) => o.id === event.over?.id)
    if (from !== -1 && to !== -1 && from !== to) onChange(arrayMove(options, from, to))
  }
  return (
    <Stack gap={6}>
      <Text fz="sm" fw={500}>
        {t('databases.property.options')}
      </Text>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={options.map((o) => o.id)} strategy={verticalListSortingStrategy}>
          <div className="tp-option-settings">
            {options.map((option) => (
              <SortableOption
                key={option.id}
                option={option}
                onChange={(next) => onChange(options.map((o) => (o.id === option.id ? next : o)))}
                onRemove={() => onChange(options.filter((o) => o.id !== option.id))}
              />
            ))}
          </div>
        </SortableContext>
      </DndContext>
      <Group gap="xs">
        <TextInput
          size="xs"
          flex={1}
          value={name}
          placeholder={t('databases.property.newOption')}
          onChange={(e) => setName(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              add()
            }
          }}
          data-testid="new-option"
        />
        <Button size="xs" variant="light" leftSection={<Plus size={14} />} onClick={add} disabled={!name.trim()}>
          {t('common.add')}
        </Button>
      </Group>
      {options.length > 0 && (
        <Group gap={4}>
          {options.map((o) => (
            <OptionPill key={o.id} name={o.name || '…'} color={o.color} />
          ))}
        </Group>
      )}
    </Stack>
  )
}

function StatusSettings({
  definition,
  onChange,
}: {
  definition: Extract<PropertyDefinition, { type: 'status' }>
  onChange(next: PropertyDefinition): void
}) {
  const { t } = useTranslation()
  const sensors = useOptionSensors()
  const options = definition.config.options
  const [names, setNames] = useState<Record<StatusGroup, string>>({ todo: '', in_progress: '', done: '' })
  const set = (next: StatusOption[], defaultOptionId = definition.config.defaultOptionId) =>
    onChange({
      ...definition,
      config: { options: next, defaultOptionId: next.some((o) => o.id === defaultOptionId) ? defaultOptionId : null },
    })
  const onDragEnd = (event: DragEndEvent) => {
    const from = options.findIndex((o) => o.id === event.active.id)
    const to = options.findIndex((o) => o.id === event.over?.id)
    if (from === -1 || to === -1 || from === to) return
    // Moving into another group's place moves the option into that group.
    const moved = arrayMove(options, from, to)
    set(moved.map((o) => (o.id === event.active.id ? { ...o, group: options[to]!.group } : o)))
  }
  return (
    <Stack gap="sm">
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={options.map((o) => o.id)} strategy={verticalListSortingStrategy}>
          {STATUS_GROUPS.map((group) => (
            <Stack key={group} gap={4}>
              <Text className="tp-label">{t(`databases.statusGroup.${group}`)}</Text>
              {options
                .filter((o) => o.group === group)
                .map((option) => (
                  <SortableOption
                    key={option.id}
                    option={option}
                    onChange={(next) => set(options.map((o) => (o.id === option.id ? { ...o, ...next } : o)))}
                    onRemove={() => options.length > 1 && set(options.filter((o) => o.id !== option.id))}
                    extra={
                      <Menu withinPortal zIndex={420}>
                        <Menu.Target>
                          <Button size="compact-xs" variant="subtle" color="gray">
                            {t(`databases.statusGroup.${option.group}`)}
                          </Button>
                        </Menu.Target>
                        <Menu.Dropdown>
                          {STATUS_GROUPS.map((g) => (
                            <Menu.Item
                              key={g}
                              onClick={() => set(options.map((o) => (o.id === option.id ? { ...o, group: g } : o)))}
                            >
                              {t(`databases.statusGroup.${g}`)}
                            </Menu.Item>
                          ))}
                        </Menu.Dropdown>
                      </Menu>
                    }
                  />
                ))}
              <TextInput
                size="xs"
                value={names[group]}
                placeholder={t('databases.property.newOption')}
                onChange={(e) => setNames({ ...names, [group]: e.currentTarget.value })}
                onKeyDown={(e) => {
                  const name = names[group].trim()
                  if (e.key !== 'Enter' || !name) return
                  e.preventDefault()
                  set([
                    ...options,
                    {
                      id: newOptionId(),
                      name,
                      color: group === 'done' ? 'green' : group === 'in_progress' ? 'blue' : 'gray',
                      group,
                    },
                  ])
                  setNames({ ...names, [group]: '' })
                }}
              />
            </Stack>
          ))}
        </SortableContext>
      </DndContext>
      <Select
        label={t('databases.property.defaultStatus')}
        value={definition.config.defaultOptionId}
        placeholder={t('databases.property.defaultStatusFirst')}
        clearable
        data={options.map((o) => ({ value: o.id, label: o.name }))}
        onChange={(v) => set(options, v)}
        comboboxProps={{ zIndex: 400 }}
      />
    </Stack>
  )
}
