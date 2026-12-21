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
  horizontalListSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { ActionIcon, Menu, TextInput, Tooltip, UnstyledButton } from '@mantine/core'
import { VIEW_TYPES, type View, type ViewType } from '@twigpage/schema/api'
import {
  Calendar,
  ChartGantt,
  Copy,
  LayoutGrid,
  LayoutList,
  Pencil,
  Plus,
  SquareKanban,
  Table2,
  Trash2,
} from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { stillHere } from '../../lib/attention.ts'
import { modalsConfirm } from '../../lib/confirm.tsx'
import { useGone } from '../../lib/gone.ts'
import { once } from '../../lib/once.ts'
import { useOpenInView } from '../../lib/useOpenInView.ts'
import { useViewActions } from '../actions.ts'
import { useDb } from '../context.tsx'
import { boardField } from '../views/BoardView.tsx'

const ICONS: Record<ViewType, typeof Table2> = {
  table: Table2,
  board: SquareKanban,
  list: LayoutList,
  gallery: LayoutGrid,
  calendar: Calendar,
  timeline: ChartGantt,
}

export function ViewIcon({ type, size = 15 }: { type: ViewType; size?: number }) {
  const Icon = ICONS[type]
  return <Icon size={size} strokeWidth={1.75} aria-hidden />
}

/** Tabs of the views: switch, add, rename, duplicate, reorder, change type and delete. */
export function ViewTabs({
  views,
  active,
  onSelect,
}: {
  views: View[]
  active: string
  onSelect(viewId: string): void
}) {
  const { t } = useTranslation()
  const { database, canEdit } = useDb()
  const { createView, patchView, deleteView } = useViewActions(database.id)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const [renaming, setRenaming] = useState<string | null>(null)
  const row = useRef<HTMLDivElement>(null)
  useOpenInView(row, '[data-active]', active)

  const configFor = (type: ViewType): Partial<View['config']> => {
    if (type === 'board') {
      const field = boardField(database.properties)
      return field ? { groupBy: field.id } : {}
    }
    if (type === 'calendar' || type === 'timeline') {
      const date = database.properties.find((p) => p.type === 'date')
      return { ...(date ? { dateField: date.id } : {}), zoom: type === 'timeline' ? 'week' : 'month' }
    }
    if (type === 'gallery') return { cover: 'page_cover', cardSize: 'medium' }
    return {}
  }
  /** The new view is shown at once, unless the person has gone on to something else before the server has answered. */
  const createAndShow = (input: Parameters<typeof createView>[0], after?: string) =>
    once(`view of ${database.id}: ${after ?? input.type}`, async () => {
      const here = stillHere()
      const view = await createView(input)
      if (!view) return
      if (after) await patchView(view.id, { after })
      if (here()) onSelect(view.id)
    })
  const add = (type: ViewType) =>
    createAndShow({ name: t(`databases.viewType.${type}`), type, config: configFor(type) })
  const duplicate = (view: View) =>
    createAndShow(
      { name: t('databases.views.copyName', { name: view.name }), type: view.type, config: view.config },
      view.id,
    )
  const onDragEnd = (event: DragEndEvent) => {
    const from = views.findIndex((v) => v.id === event.active.id)
    const to = views.findIndex((v) => v.id === event.over?.id)
    if (from === -1 || to === -1 || from === to) return
    // The view lands at the index of the one it was dropped on; "after" names its new left neighbour.
    const rest = views.filter((v) => v.id !== event.active.id)
    void patchView(String(event.active.id), { after: to === 0 ? null : (rest[to - 1]?.id ?? null) })
  }

  return (
    // Only tabs may be in a tab list: the drag and drop context adds hidden texts, and "add" is a button.
    <div ref={row} className="tp-view-tabs" data-testid="view-tabs">
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <div className="tp-view-tab-list" role="tablist" aria-label={t('databases.views.label')}>
          <SortableContext items={views.map((v) => v.id)} strategy={horizontalListSortingStrategy} disabled={!canEdit}>
            {views.map((view) => (
              <Tab
                key={view.id}
                view={view}
                active={view.id === active}
                canEdit={canEdit}
                canDelete={views.length > 1}
                renaming={renaming === view.id}
                onSelect={() => onSelect(view.id)}
                onRename={(name) => {
                  setRenaming(null)
                  if (name?.trim()) void patchView(view.id, { name: name.trim() })
                }}
                onStartRename={() => setRenaming(view.id)}
                onDuplicate={() => void duplicate(view)}
                onType={(type) =>
                  void patchView(view.id, { type, config: { ...configFor(type), ...pick(view, type) } })
                }
                onDelete={() =>
                  modalsConfirm({
                    title: t('databases.views.deleteTitle'),
                    message: t('databases.views.deleteMessage', { name: view.name }),
                    confirmLabel: t('common.delete'),
                    danger: true,
                    onConfirm: async () => {
                      const index = views.findIndex((v) => v.id === view.id)
                      const here = stillHere()
                      if ((await deleteView(view.id)) && view.id === active && here())
                        onSelect(views[index === 0 ? 1 : index - 1]!.id)
                    },
                  })
                }
              />
            ))}
          </SortableContext>
        </div>
      </DndContext>
      {canEdit && (
        <Menu position="bottom-start" withinPortal zIndex={410}>
          <Menu.Target>
            <Tooltip label={t('databases.views.add')}>
              <ActionIcon
                variant="subtle"
                color="gray"
                size="sm"
                aria-label={t('databases.views.add')}
                data-testid="add-view"
              >
                <Plus size={15} />
              </ActionIcon>
            </Tooltip>
          </Menu.Target>
          <Menu.Dropdown>
            {VIEW_TYPES.map((type) => (
              <Menu.Item
                key={type}
                leftSection={<ViewIcon type={type} />}
                onClick={() => void add(type)}
                data-testid={`add-view-${type}`}
              >
                {t(`databases.viewType.${type}`)}
              </Menu.Item>
            ))}
          </Menu.Dropdown>
        </Menu>
      )}
    </div>
  )
}

/** Keeps a view's grouping or date when its type changes, where the new type uses them. */
function pick(view: View, type: ViewType): Partial<View['config']> {
  if (type === 'board' && view.config.groupBy) return { groupBy: view.config.groupBy }
  if ((type === 'calendar' || type === 'timeline') && view.config.dateField) return { dateField: view.config.dateField }
  return {}
}

function RenameInput({ name, onDone }: { name: string; onDone(name: string | null): void }) {
  const { t } = useTranslation()
  const [before] = useState(name)
  const [text, setText] = useState(name)
  const done = useRef(false)
  const finish = (next: string) => {
    if (done.current) return
    done.current = true
    onDone(next.trim() === before ? null : next)
  }
  useGone(() => finish(text))
  return (
    <TextInput
      size="xs"
      autoFocus
      w={160}
      value={text}
      aria-label={t('databases.views.name')}
      onChange={(e) => setText(e.currentTarget.value)}
      onBlur={() => finish(text)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(text)
        if (e.key === 'Escape') finish(before)
      }}
      data-testid="view-rename"
    />
  )
}

function Tab({
  view,
  active,
  canEdit,
  canDelete,
  renaming,
  onSelect,
  onRename,
  onStartRename,
  onDuplicate,
  onType,
  onDelete,
}: {
  view: View
  active: boolean
  canEdit: boolean
  canDelete: boolean
  renaming: boolean
  onSelect(): void
  /** Null: the name stays as it is, whoever may have changed it meanwhile. */
  onRename(name: string | null): void
  onStartRename(): void
  onDuplicate(): void
  onType(type: ViewType): void
  onDelete(): void
}) {
  const { t } = useTranslation()
  const sortable = useSortable({ id: view.id, disabled: !canEdit || renaming })
  const [menu, setMenu] = useState(false)
  const style = { transform: CSS.Translate.toString(sortable.transform), transition: sortable.transition }
  if (renaming) return <RenameInput name={view.name} onDone={onRename} />
  return (
    <Menu
      opened={menu}
      // The target toggles the menu on every click. Only the tab that is already open may do that: a click on another
      // tab switches to it and nothing more.
      onChange={(opened) => setMenu(opened && active && canEdit)}
      position="bottom-start"
      withinPortal
      zIndex={410}
      width={220}
    >
      <Menu.Target>
        <UnstyledButton
          ref={sortable.setNodeRef}
          style={style}
          className="tp-view-tab"
          data-active={active || undefined}
          data-testid="view-tab"
          {...sortable.attributes}
          {...sortable.listeners}
          role="tab"
          aria-selected={active}
          onClick={() => (active && canEdit ? setMenu(true) : onSelect())}
          onDoubleClick={() => canEdit && onStartRename()}
          onContextMenu={(e) => {
            if (!canEdit) return
            e.preventDefault()
            setMenu(true)
          }}
        >
          <ViewIcon type={view.type} />
          <span className="tp-view-tab-name">{view.name}</span>
        </UnstyledButton>
      </Menu.Target>
      {canEdit && (
        <Menu.Dropdown data-testid="view-menu">
          <Menu.Item leftSection={<Pencil size={15} />} onClick={onStartRename} data-testid="view-menu-rename">
            {t('databases.views.rename')}
          </Menu.Item>
          <Menu.Item leftSection={<Copy size={15} />} onClick={onDuplicate} data-testid="view-menu-duplicate">
            {t('databases.views.duplicate')}
          </Menu.Item>
          <Menu.Sub>
            <Menu.Sub.Target>
              <Menu.Sub.Item leftSection={<ViewIcon type={view.type} />} data-testid="view-menu-type">
                {t('databases.views.type')}
              </Menu.Sub.Item>
            </Menu.Sub.Target>
            <Menu.Sub.Dropdown>
              {VIEW_TYPES.map((type) => (
                <Menu.Item
                  key={type}
                  leftSection={<ViewIcon type={type} />}
                  onClick={() => onType(type)}
                  rightSection={type === view.type ? '✓' : null}
                  data-testid={`view-type-${type}`}
                >
                  {t(`databases.viewType.${type}`)}
                </Menu.Item>
              ))}
            </Menu.Sub.Dropdown>
          </Menu.Sub>
          {canDelete && (
            <>
              <Menu.Divider />
              <Menu.Item
                color="red"
                leftSection={<Trash2 size={15} />}
                onClick={onDelete}
                data-testid="view-menu-delete"
              >
                {t('databases.views.delete')}
              </Menu.Item>
            </>
          )}
        </Menu.Dropdown>
      )}
    </Menu>
  )
}
