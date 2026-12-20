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
  Button,
  CloseButton,
  Divider,
  Group,
  Menu,
  Popover,
  SegmentedControl,
  Select,
  Stack,
  Switch,
  Text,
  TextInput,
  Tooltip,
  UnstyledButton,
} from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { useQueryClient } from '@tanstack/react-query'
import type { Property, Sort, ViewColumnChange, ViewConfig } from '@twigpage/schema/api'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  Download,
  Eye,
  EyeOff,
  FileText,
  GripVertical,
  Layers,
  Link2,
  ListFilter,
  ListTree,
  MoreHorizontal,
  PanelRight,
  Plus,
  Search,
  Settings2,
  Square,
  SquareArrowOutUpRight,
  Upload,
  X,
} from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { copyText } from '../../lib/clipboard.ts'
import { notifyError, notifySuccess } from '../../lib/notify.ts'
import { PageIcon } from '../../lib/PageIcon.tsx'
import { absolutePageUrl, pagePath } from '../../lib/page-url.ts'
import { PHONE_QUERY } from '../../shell/Layout.tsx'
import { useViewActions } from '../actions.ts'
import { dbApi } from '../api.ts'
import { type PeekMode, useDb, useView } from '../context.tsx'
import { createRow, dbKeys, hasUnsaved, type RowSet, updateDatabaseCache, useDrafts } from '../data.ts'
import { asChips, countConditions, defaultCondition, fromChips, valuesForNewRow } from '../model/filters.ts'
import { useOpenNew } from '../open-new.ts'
import { PropertyIcon } from '../properties/icons.tsx'
import { usePeekMode, useScreen } from '../screen.ts'
import { FieldPicker, FilterChips, fieldProp, NestedFilterEditor } from './FilterEditor.tsx'

const iconProps = { size: 16, strokeWidth: 1.75 }

/** Fields a view can be grouped by, and the grouping modes they allow. */
export function groupable(prop: Property | null): boolean {
  if (!prop) return true
  return !['files', 'rollup', 'unique_id'].includes(prop.type)
}

function ToolButton({
  label,
  icon,
  active,
  onClick,
  testId,
  ...rest
}: {
  label: string
  icon: React.ReactNode
  active?: boolean
  onClick?: () => void
  testId: string
}) {
  const isPhone = useMediaQuery(PHONE_QUERY)
  if (isPhone)
    return (
      <ActionIcon
        variant={active ? 'light' : 'subtle'}
        color={active ? undefined : 'gray'}
        aria-label={label}
        onClick={onClick}
        data-testid={testId}
        {...rest}
      >
        {icon}
      </ActionIcon>
    )
  return (
    <Button
      size="compact-sm"
      variant={active ? 'light' : 'subtle'}
      color={active ? undefined : 'gray'}
      leftSection={icon}
      title={label}
      onClick={onClick}
      data-testid={testId}
      {...rest}
      // Last: a popover or menu around the button passes an empty one.
      className="tp-tool-button"
    >
      {label}
    </Button>
  )
}

/** Buttons above a view: filter, sort, group, properties, search, more, new. */
export function Toolbar() {
  const { t } = useTranslation()
  const { database, canEdit } = useDb()
  const { view, draft } = useView()
  const setDraft = useDrafts((s) => s.set)
  const screen = useScreen()
  const filter = draft?.filter !== undefined ? draft.filter : view.config.filter
  const sorts = draft?.sorts !== undefined ? draft.sorts : view.config.sorts
  const conditions = countConditions(filter)
  const [searchOpen, setSearchOpen] = useState(Boolean(draft?.search))

  const addFilter = (field: string) => {
    const chips = asChips(filter)
    const condition = defaultCondition(field, fieldProp(database, field))
    if (chips) {
      setDraft(view.id, { filter: fromChips([...chips, condition]) })
      screen.setOpenChip(chips.length)
    } else if (filter && filter.kind !== 'condition')
      setDraft(view.id, { filter: { ...filter, items: [...filter.items, condition] } })
    screen.setFiltersShown(true)
  }

  const groupedViews = ['table', 'board', 'list', 'gallery'].includes(view.type)
  return (
    <Group gap={2} wrap="nowrap" className="tp-db-toolbar" data-testid="db-toolbar">
      {conditions > 0 ? (
        <ToolButton
          label={t('databases.toolbar.filterCount', { count: conditions })}
          icon={<ListFilter {...iconProps} />}
          active
          onClick={() => screen.setFiltersShown(!screen.filtersShown)}
          testId="toolbar-filter"
        />
      ) : (
        <FieldPicker database={database} onPick={addFilter}>
          <ToolButton
            label={t('databases.toolbar.filter')}
            icon={<ListFilter {...iconProps} />}
            testId="toolbar-filter"
          />
        </FieldPicker>
      )}
      <SortButton sorts={sorts} onChange={(next) => setDraft(view.id, { sorts: next })} />
      {groupedViews && <GroupButton />}
      <PropertiesButton />
      {searchOpen ? (
        <TextInput
          size="xs"
          w={170}
          autoFocus
          leftSection={<Search size={14} />}
          value={draft?.search ?? ''}
          placeholder={t('common.search')}
          aria-label={t('databases.toolbar.search')}
          onChange={(e) => setDraft(view.id, { search: e.currentTarget.value })}
          onBlur={() => !draft?.search && setSearchOpen(false)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setDraft(view.id, { search: '' })
              setSearchOpen(false)
            }
          }}
          rightSection={
            draft?.search ? (
              <CloseButton
                size="xs"
                aria-label={t('common.close')}
                onClick={() => {
                  setDraft(view.id, { search: '' })
                  setSearchOpen(false)
                }}
              />
            ) : null
          }
          data-testid="toolbar-search-input"
        />
      ) : (
        <Tooltip label={t('databases.toolbar.search')}>
          <ActionIcon
            variant="subtle"
            color="gray"
            aria-label={t('databases.toolbar.search')}
            onClick={() => setSearchOpen(true)}
            data-testid="toolbar-search"
          >
            <Search {...iconProps} />
          </ActionIcon>
        </Tooltip>
      )}
      <MoreMenu />
      {canEdit && <NewRowButton />}
    </Group>
  )
}

/** Chips of the personal or saved filter and sorts, with "Save for everyone" and "Reset" for unsaved ones. */
export function FilterBar() {
  const { t } = useTranslation()
  const { database, canEdit } = useDb()
  const { view, draft } = useView()
  const { patchView } = useViewActions(database.id)
  const setDraft = useDrafts((s) => s.set)
  const reset = useDrafts((s) => s.reset)
  const screen = useScreen()
  const filter = draft?.filter !== undefined ? draft.filter : view.config.filter
  const sorts = draft?.sorts !== undefined ? draft.sorts : view.config.sorts
  const unsaved = hasUnsaved(draft)
  const conditions = countConditions(filter)
  if (!unsaved && ((conditions === 0 && sorts.length === 0) || !screen.filtersShown)) return null
  const save = async () => {
    const saved = await patchView(view.id, {
      config: {
        ...(draft?.filter !== undefined ? { filter: draft.filter } : {}),
        ...(draft?.sorts !== undefined ? { sorts: draft.sorts } : {}),
      },
    })
    // Not if the person has changed something since: only they can see that part.
    const now = useDrafts.getState().drafts[view.id]
    if (saved && now?.filter === draft?.filter && now?.sorts === draft?.sorts) {
      const search = now?.search
      reset(view.id)
      if (search) setDraft(view.id, { search })
    }
  }
  return (
    <Group gap={6} className="tp-filter-bar" wrap="wrap" data-testid="filter-bar">
      {sorts.length > 0 && <SortChip sorts={sorts} onChange={(next) => setDraft(view.id, { sorts: next })} />}
      {sorts.length > 0 && conditions > 0 && <Divider orientation="vertical" />}
      <FilterChips
        database={database}
        filter={filter}
        onChange={(next) => setDraft(view.id, { filter: next })}
        openField={screen.openChip}
        onOpened={() => screen.setOpenChip(null)}
        readOnly={false}
      />
      <FieldPicker
        database={database}
        onPick={(field) => {
          const chips = asChips(filter)
          const condition = defaultCondition(field, fieldProp(database, field))
          if (chips) {
            setDraft(view.id, { filter: fromChips([...chips, condition]) })
            screen.setOpenChip(chips.length)
          } else if (filter && filter.kind !== 'condition')
            setDraft(view.id, { filter: { ...filter, items: [...filter.items, condition] } })
        }}
      >
        <Button
          size="compact-xs"
          variant="subtle"
          color="gray"
          leftSection={<Plus size={13} />}
          data-testid="filter-add"
        >
          {t('databases.filter.add')}
        </Button>
      </FieldPicker>
      <Popover position="bottom-start" shadow="md" withinPortal zIndex={410} trapFocus returnFocus>
        <Popover.Target>
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            leftSection={<ListTree size={13} />}
            data-testid="filter-advanced"
          >
            {t('databases.filter.advanced')}
          </Button>
        </Popover.Target>
        <Popover.Dropdown p="sm" maw="min(760px, 96vw)">
          <NestedFilterEditor
            database={database}
            filter={filter}
            onChange={(next) => setDraft(view.id, { filter: next })}
            readOnly={false}
          />
        </Popover.Dropdown>
      </Popover>
      {unsaved && (
        <Group gap={4} ml="auto" className="tp-unsaved" data-testid="unsaved-view">
          <Text fz="xs" c="dimmed">
            {t('databases.toolbar.onlyYou')}
          </Text>
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            onClick={() => reset(view.id)}
            data-testid="view-reset"
          >
            {t('databases.toolbar.reset')}
          </Button>
          {canEdit && (
            <Button size="compact-xs" variant="light" onClick={() => void save()} data-testid="view-save">
              {t('databases.toolbar.saveForEveryone')}
            </Button>
          )}
        </Group>
      )}
    </Group>
  )
}

function SortChip({ sorts, onChange }: { sorts: Sort[]; onChange(sorts: Sort[]): void }) {
  const { t } = useTranslation()
  const { database } = useDb()
  const first = sorts[0]!
  const name = first.field === 'title' ? t('databases.title') : (fieldProp(database, first.field)?.name ?? '?')
  return (
    <Popover position="bottom-start" shadow="md" withinPortal zIndex={410} trapFocus returnFocus>
      <Popover.Target>
        <UnstyledButton className="tp-chip" data-active data-testid="sort-chip">
          {first.direction === 'asc' ? <ArrowUp size={13} /> : <ArrowDown size={13} />}
          <span className="tp-chip-name">
            {sorts.length > 1 ? t('databases.sort.count', { count: sorts.length }) : name}
          </span>
          <ChevronDown size={12} />
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown p="xs">
        <SortEditor sorts={sorts} onChange={onChange} />
      </Popover.Dropdown>
    </Popover>
  )
}

function SortButton({ sorts, onChange }: { sorts: Sort[]; onChange(sorts: Sort[]): void }) {
  const { t } = useTranslation()
  return (
    <Popover position="bottom-end" shadow="md" withinPortal zIndex={410} trapFocus returnFocus>
      <Popover.Target>
        <ToolButton
          label={sorts.length ? t('databases.sort.count', { count: sorts.length }) : t('databases.toolbar.sort')}
          icon={<ArrowUpDown {...iconProps} />}
          active={sorts.length > 0}
          testId="toolbar-sort"
        />
      </Popover.Target>
      <Popover.Dropdown p="xs">
        <SortEditor sorts={sorts} onChange={onChange} />
      </Popover.Dropdown>
    </Popover>
  )
}

function SortEditor({ sorts, onChange }: { sorts: Sort[]; onChange(sorts: Sort[]): void }) {
  const { t } = useTranslation()
  const { database } = useDb()
  const fields = [
    { value: 'title', label: t('databases.title') },
    ...database.properties.filter((p) => !['files'].includes(p.type)).map((p) => ({ value: p.id, label: p.name })),
  ]
  return (
    <Stack gap={6} miw={300} data-testid="sort-editor">
      {sorts.length === 0 && (
        <Text fz="sm" c="dimmed">
          {t('databases.sort.none')}
        </Text>
      )}
      {sorts.map((sort, index) => (
        <Group key={sort.field} gap={6} wrap="nowrap">
          <Select
            size="xs"
            flex={1}
            data={fields.filter((f) => f.value === sort.field || !sorts.some((s) => s.field === f.value))}
            value={sort.field}
            allowDeselect={false}
            searchable
            aria-label={t('databases.sort.field')}
            onChange={(field) => field && onChange(sorts.map((s, i) => (i === index ? { ...s, field } : s)))}
            comboboxProps={{ withinPortal: true, zIndex: 420 }}
          />
          <SegmentedControl
            size="xs"
            value={sort.direction}
            data={[
              { value: 'asc', label: t('databases.sort.asc') },
              { value: 'desc', label: t('databases.sort.desc') },
            ]}
            onChange={(direction) =>
              onChange(sorts.map((s, i) => (i === index ? { ...s, direction: direction as 'asc' | 'desc' } : s)))
            }
          />
          <ActionIcon
            variant="subtle"
            color="gray"
            aria-label={`${t('common.remove')}: ${fields.find((f) => f.value === sort.field)?.label ?? ''}`}
            onClick={() => onChange(sorts.filter((_, i) => i !== index))}
          >
            <X size={14} />
          </ActionIcon>
        </Group>
      ))}
      {sorts.length < 10 && (
        <FieldPicker
          database={database}
          exclude={sorts.map((s) => s.field)}
          onPick={(field) => onChange([...sorts, { field, direction: 'asc' }])}
        >
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            leftSection={<Plus size={13} />}
            data-testid="sort-add"
          >
            {t('databases.sort.add')}
          </Button>
        </FieldPicker>
      )}
    </Stack>
  )
}

const GROUP_MODES: Record<string, ViewConfig['groupMode'][]> = {
  status: ['value', 'group'],
  date: ['day', 'week', 'month', 'year'],
  created_time: ['day', 'week', 'month', 'year'],
  edited_time: ['day', 'week', 'month', 'year'],
}

function GroupButton() {
  const { t } = useTranslation()
  const { database, canEdit } = useDb()
  const { view } = useView()
  const { patchView } = useViewActions(database.id)
  const groupBy = view.config.groupBy
  const prop = groupBy ? fieldProp(database, groupBy) : null
  const modes = prop ? (GROUP_MODES[prop.type] ?? null) : null
  const fields = [
    { value: 'title', label: t('databases.title') },
    ...database.properties.filter((p) => groupable(p)).map((p) => ({ value: p.id, label: p.name })),
  ]
  return (
    <Popover position="bottom-end" shadow="md" withinPortal zIndex={410} trapFocus returnFocus>
      <Popover.Target>
        <ToolButton
          label={
            groupBy
              ? t('databases.group.by', { name: groupBy === 'title' ? t('databases.title') : (prop?.name ?? '?') })
              : t('databases.toolbar.group')
          }
          icon={<Layers {...iconProps} />}
          active={Boolean(groupBy)}
          testId="toolbar-group"
        />
      </Popover.Target>
      <Popover.Dropdown p="sm" w={300}>
        <Stack gap="sm" data-testid="group-editor">
          <Select
            size="xs"
            label={t('databases.group.field')}
            placeholder={t('databases.group.none')}
            data={fields}
            value={groupBy}
            clearable={view.type !== 'board'}
            disabled={!canEdit}
            searchable
            onChange={(field) => {
              const next = field ? fieldProp(database, field) : null
              const mode = next ? (GROUP_MODES[next.type]?.[0] ?? 'value') : 'value'
              void patchView(view.id, { config: { groupBy: field, groupMode: mode, hiddenGroups: [], groupOrder: [] } })
            }}
            comboboxProps={{ withinPortal: true, zIndex: 420 }}
            data-testid="group-field"
          />
          {modes && (
            <Select
              size="xs"
              label={t('databases.group.mode')}
              data={modes.map((m) => ({ value: m, label: t(`databases.groupMode.${m}`) }))}
              value={view.config.groupMode}
              allowDeselect={false}
              disabled={!canEdit}
              onChange={(mode) =>
                mode &&
                void patchView(view.id, {
                  config: { groupMode: mode as ViewConfig['groupMode'], hiddenGroups: [], groupOrder: [] },
                })
              }
              comboboxProps={{ withinPortal: true, zIndex: 420 }}
            />
          )}
          {groupBy && (
            <Switch
              size="xs"
              label={t('databases.group.hideEmpty')}
              checked={view.config.hideEmptyGroups}
              disabled={!canEdit}
              onChange={(e) => void patchView(view.id, { config: { hideEmptyGroups: e.currentTarget.checked } })}
            />
          )}
          {groupBy && view.config.hiddenGroups.length > 0 && (
            <Button
              size="compact-xs"
              variant="subtle"
              color="gray"
              disabled={!canEdit}
              leftSection={<Eye size={13} />}
              onClick={() =>
                void patchView(view.id, { groups: view.config.hiddenGroups.map((key) => ({ key, hidden: false })) })
              }
            >
              {t('databases.group.showHidden', { count: view.config.hiddenGroups.length })}
            </Button>
          )}
        </Stack>
      </Popover.Dropdown>
    </Popover>
  )
}

function SortableProperty({
  prop,
  visible,
  onToggle,
  disabled,
}: {
  prop: Property
  visible: boolean
  onToggle(): void
  disabled: boolean
}) {
  const { t } = useTranslation()
  const sortable = useSortable({ id: prop.id, disabled })
  const label = visible ? t('databases.property.hide') : t('databases.property.show')
  return (
    <div
      ref={sortable.setNodeRef}
      className="tp-prop-row"
      style={{ transform: CSS.Transform.toString(sortable.transform), transition: sortable.transition }}
      data-testid="visible-property"
    >
      {!disabled && (
        <button
          type="button"
          className="tp-drag-handle"
          {...sortable.attributes}
          {...sortable.listeners}
          aria-label={`${t('databases.property.reorder')}: ${prop.name}`}
        >
          <GripVertical size={14} />
        </button>
      )}
      <PropertyIcon type={prop.type} />
      <Text fz="sm" flex={1} truncate>
        {prop.name}
      </Text>
      <ActionIcon
        variant="subtle"
        color="gray"
        size="sm"
        disabled={disabled}
        aria-label={`${label}: ${prop.name}`}
        onClick={onToggle}
      >
        {visible ? <Eye size={14} /> : <EyeOff size={14} />}
      </ActionIcon>
    </div>
  )
}

function PropertiesButton() {
  const { t } = useTranslation()
  const { database, canEdit } = useDb()
  const { view, columns } = useView()
  const { patchView } = useViewActions(database.id)
  const screen = useScreen()
  const [opened, setOpened] = useState(false)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const visible = new Set(columns.map((prop) => prop.id))
  // Visible ones in their order, then the hidden ones.
  const ordered = [...columns, ...database.properties.filter((p) => !visible.has(p.id))]
  const save = (changes: ViewColumnChange[]) => void patchView(view.id, { columns: changes })
  const toggle = (prop: Property) => save([{ field: prop.id, shown: !visible.has(prop.id) }])
  const onDragEnd = (event: DragEndEvent) => {
    const ids = ordered.map((p) => p.id)
    const from = ids.indexOf(String(event.active.id))
    const to = ids.indexOf(String(event.over?.id))
    if (from === -1 || to === -1 || from === to) return
    const left = arrayMove(ids, from, to).slice(0, to)
    save([{ field: ids[from]!, after: left.findLast((id) => visible.has(id)) ?? 'title' }])
  }
  return (
    <Popover
      opened={opened}
      onChange={setOpened}
      position="bottom-end"
      shadow="md"
      withinPortal
      zIndex={410}
      trapFocus
      returnFocus
    >
      <Popover.Target>
        <ToolButton
          label={t('databases.toolbar.properties')}
          icon={<Settings2 {...iconProps} />}
          onClick={() => setOpened((o) => !o)}
          testId="toolbar-properties"
        />
      </Popover.Target>
      <Popover.Dropdown p="xs" w={290}>
        <Stack gap={4}>
          <Group justify="space-between">
            <Text fz="xs" fw={600} c="dimmed">
              {t('databases.property.shownInView')}
            </Text>
            {canEdit && (
              <Group gap={4}>
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  onClick={() =>
                    save(
                      database.properties.map((prop, i, all) => ({
                        field: prop.id,
                        shown: true,
                        after: all[i - 1]?.id ?? 'title',
                      })),
                    )
                  }
                >
                  {t('databases.property.showAll')}
                </Button>
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  onClick={() => save(columns.map((prop) => ({ field: prop.id, shown: false })))}
                >
                  {t('databases.property.hideAll')}
                </Button>
              </Group>
            )}
          </Group>
          <div className="tp-prop-row" data-disabled>
            <PropertyIcon type="title" />
            <Text fz="sm" flex={1}>
              {t('databases.title')}
            </Text>
          </div>
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
            <SortableContext items={ordered.map((p) => p.id)} strategy={verticalListSortingStrategy}>
              <div className="tp-prop-list">
                {ordered.map((prop) => (
                  <SortableProperty
                    key={prop.id}
                    prop={prop}
                    visible={visible.has(prop.id)}
                    onToggle={() => toggle(prop)}
                    disabled={!canEdit}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
          {canEdit && (
            <>
              <Divider />
              <Button
                size="compact-sm"
                variant="subtle"
                color="gray"
                leftSection={<Plus size={14} />}
                onClick={() => {
                  setOpened(false)
                  screen.editProperty({ mode: 'create', view })
                }}
                data-testid="property-new"
              >
                {t('databases.property.new')}
              </Button>
              <Button
                size="compact-sm"
                variant="subtle"
                color="gray"
                leftSection={<Settings2 size={14} />}
                onClick={() => {
                  setOpened(false)
                  screen.setDialog('properties')
                }}
              >
                {t('databases.property.manage')}
              </Button>
            </>
          )}
        </Stack>
      </Popover.Dropdown>
    </Popover>
  )
}

function MoreMenu() {
  const { t } = useTranslation()
  const { database, canEdit, compact } = useDb()
  const { view } = useView()
  const { patchView } = useViewActions(database.id)
  const screen = useScreen()
  const [peek, setPeek] = usePeekMode()
  const hasParent = database.properties.some(
    (p) =>
      p.type === 'relation' &&
      p.config.databaseId === database.id &&
      (p.config.role === 'parent' || p.config.role === 'children'),
  )
  const link = `${absolutePageUrl(database.id, database.title)}?view=${view.id}`
  const modes: { mode: PeekMode; icon: React.ReactNode }[] = [
    { mode: 'side', icon: <PanelRight size={15} /> },
    { mode: 'center', icon: <Square size={15} /> },
    { mode: 'page', icon: <SquareArrowOutUpRight size={15} /> },
  ]
  return (
    <Menu position="bottom-end" withinPortal zIndex={410} width={260} closeOnItemClick>
      <Menu.Target>
        <ActionIcon variant="subtle" color="gray" aria-label={t('databases.toolbar.more')} data-testid="toolbar-more">
          <MoreHorizontal {...iconProps} />
        </ActionIcon>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>{t('databases.more.openRows')}</Menu.Label>
        {modes.map(({ mode, icon }) => (
          <Menu.Item
            key={mode}
            leftSection={icon}
            onClick={() => setPeek(mode)}
            rightSection={peek === mode ? '✓' : null}
          >
            {t(`databases.peek.${mode}`)}
          </Menu.Item>
        ))}
        <Menu.Divider />
        <Menu.Item
          leftSection={<Link2 size={15} />}
          onClick={() => copyText(link).then(() => notifySuccess(t('databases.more.linkCopied')), notifyError)}
          data-testid="copy-view-link"
        >
          {t('databases.more.copyLink')}
        </Menu.Item>
        <Menu.Item
          leftSection={<Download size={15} />}
          component="a"
          href={dbApi.exportUrl(database.id, view.id)}
          download
          data-testid="export-csv"
        >
          {t('databases.more.export')}
        </Menu.Item>
        {canEdit && (
          <Menu.Item
            leftSection={<Upload size={15} />}
            onClick={() => screen.setDialog('import')}
            data-testid="import-csv"
          >
            {t('databases.more.import')}
          </Menu.Item>
        )}
        {canEdit && (
          <Menu.Item
            leftSection={<Settings2 size={15} />}
            onClick={() => screen.setDialog('properties')}
            data-testid="manage-properties"
          >
            {t('databases.property.manage')}
          </Menu.Item>
        )}
        {canEdit && hasParent && (
          <Menu.Item
            leftSection={<ListTree size={15} />}
            onClick={() => void patchView(view.id, { config: { nested: !view.config.nested } })}
            rightSection={view.config.nested ? '✓' : null}
          >
            {t('databases.more.subItems')}
          </Menu.Item>
        )}
        {compact && (
          <>
            <Menu.Divider />
            <Menu.Item
              leftSection={<SquareArrowOutUpRight size={15} />}
              component="a"
              href={`${pagePath(database.id, database.title)}?view=${view.id}`}
            >
              {t('databases.more.openDatabase')}
            </Menu.Item>
          </>
        )}
      </Menu.Dropdown>
    </Menu>
  )
}

/** "New" with the default template; the arrow offers the other templates and an empty row. */
function NewRowButton() {
  const { t } = useTranslation()
  const client = useQueryClient()
  const openNew = useOpenNew()
  const { database, spaceId, me, openRow } = useDb()
  const { view, draft, spec } = useView()
  const [busy, setBusy] = useState(false)
  const filter = draft?.filter !== undefined ? draft.filter : view.config.filter
  const create = async (templateId: string | null) => {
    setBusy(true)
    await openNew(
      `template ${templateId}`,
      () =>
        createRow(
          client,
          { id: database.id, spaceId },
          { change: valuesForNewRow(filter, database.properties, me), templateId, into: spec },
        ),
      () => ({ order: client.getQueryData<RowSet>(dbKeys.rows(database.id, spec))?.rows.map((r) => r.id) }),
    )
    setBusy(false)
  }
  const newTemplate = () =>
    openNew('new template', async () => {
      try {
        const template = await dbApi.createTemplate(database.id, { title: t('databases.templates.newTitle') })
        updateDatabaseCache(client, database.id, (db) => ({ ...db, templates: [...db.templates, template] }))
        return template
      } catch (error) {
        notifyError(error)
        return null
      }
    })
  const setDefault = async (id: string | null) => {
    try {
      const updated = await dbApi.update(database.id, { defaultTemplateId: id })
      client.setQueryData(dbKeys.database(database.id), updated)
    } catch (error) {
      notifyError(error)
    }
  }
  return (
    <Group gap={0} wrap="nowrap" className="tp-new-row">
      <Button
        size="compact-sm"
        onClick={() => void create(database.defaultTemplateId)}
        loading={busy}
        data-testid="new-row"
        className="tp-new-row-main"
      >
        {t('databases.toolbar.new')}
      </Button>
      <Menu position="bottom-end" withinPortal zIndex={410} width={270}>
        <Menu.Target>
          <Button
            size="compact-sm"
            px={6}
            className="tp-new-row-more"
            aria-label={t('databases.templates.title')}
            data-testid="new-row-menu"
          >
            <ChevronDown size={14} />
          </Button>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Label>{t('databases.templates.title')}</Menu.Label>
          <Menu.Item leftSection={<FileText size={15} />} onClick={() => void create(null)}>
            {t('databases.templates.empty')}
          </Menu.Item>
          {database.templates.map((template) => (
            <Menu.Item
              key={template.id}
              leftSection={<PageIcon icon={template.icon} size={15} />}
              onClick={() => void create(template.id)}
              rightSection={
                database.defaultTemplateId === template.id ? (
                  <Text fz="xs" c="dimmed">
                    {t('databases.templates.default')}
                  </Text>
                ) : null
              }
            >
              {template.title || t('common.untitled')}
            </Menu.Item>
          ))}
          <Menu.Divider />
          <Menu.Item leftSection={<Plus size={15} />} onClick={() => void newTemplate()} data-testid="new-template">
            {t('databases.templates.new')}
          </Menu.Item>
          {database.templates.length > 0 && (
            <Menu.Sub>
              <Menu.Sub.Target>
                <Menu.Sub.Item>{t('databases.templates.chooseDefault')}</Menu.Sub.Item>
              </Menu.Sub.Target>
              <Menu.Sub.Dropdown>
                <Menu.Item onClick={() => void setDefault(null)}>{t('databases.templates.empty')}</Menu.Item>
                {database.templates.map((template) => (
                  <Menu.Item key={template.id} onClick={() => void setDefault(template.id)}>
                    {template.title || t('common.untitled')}
                  </Menu.Item>
                ))}
              </Menu.Sub.Dropdown>
            </Menu.Sub>
          )}
          {database.templates.length > 0 && (
            <Menu.Sub>
              <Menu.Sub.Target>
                <Menu.Sub.Item>{t('databases.templates.edit')}</Menu.Sub.Item>
              </Menu.Sub.Target>
              <Menu.Sub.Dropdown>
                {database.templates.map((template) => (
                  <Menu.Item key={template.id} onClick={() => openRow(template.id)}>
                    {template.title || t('common.untitled')}
                  </Menu.Item>
                ))}
              </Menu.Sub.Dropdown>
            </Menu.Sub>
          )}
        </Menu.Dropdown>
      </Menu>
    </Group>
  )
}
