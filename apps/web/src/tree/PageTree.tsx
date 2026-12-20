import { useDraggable, useDroppable } from '@dnd-kit/core'
import { ActionIcon, Menu, Skeleton, Text, Tooltip, VisuallyHidden } from '@mantine/core'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import { roleAtLeast, type TreeNode } from '@twigpage/schema/api'
import { ChevronRight, Lock, MoreHorizontal, Plus } from 'lucide-react'
import { memo, type RefObject, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { keys, queries } from '../api/queries.ts'
import { useGone } from '../lib/gone.ts'
import { IconPicker } from '../lib/IconPicker.tsx'
import { notifyError } from '../lib/notify.ts'
import { PageIcon } from '../lib/PageIcon.tsx'
import { pagePath } from '../lib/page-url.ts'
import { isRefusal, saveTitle, typeTitle } from '../page/title-saver.ts'
import { useCurrentPageId } from '../shell/useCurrentPageId.ts'
import { useCreatePage, useDeletePage, useMovePage, useUpdatePage } from './actions.tsx'
import { flattenTree, neededLevels, type TreeRow } from './flatten.ts'
import { PageMenuItems } from './PageMenu.tsx'
import { useDragState } from './TreeDnd.tsx'
import { useTreeState } from './tree-state.ts'

export const ROW_HEIGHT = 30
const INDENT = 14

interface Props {
  spaceId: string
  spaceName: string
  /** The sidebar's scroll container, which the virtual list scrolls with. */
  scrollRef: RefObject<HTMLElement | null>
}

/** The page tree of one space: loaded level by level, virtualised, keyboard and drag and drop enabled. */
export function PageTree({ spaceId, spaceName, scrollRef }: Props) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const expanded = useTreeState((s) => s.expanded)
  const setExpanded = useTreeState((s) => s.setExpanded)
  const root = useQuery(queries.children(spaceId, null))

  const isExpanded = useCallback((id: string) => expanded.has(id), [expanded])
  const fromCache = (parentId: string | null) => client.getQueryData<TreeNode[]>(keys.children(spaceId, parentId))
  const needed = neededLevels((parentId) => (parentId ? fromCache(parentId) : root.data), isExpanded)
  const levels = useQueries({ queries: needed.map((id) => queries.children(spaceId, id)) })
  const levelData = new Map(needed.map((id, i) => [id, levels[i]?.data]))
  // Recomputed every render: the inputs are cheap lookups and change with every loaded level.
  const rows = flattenTree((parentId) => (parentId ? levelData.get(parentId) : root.data), isExpanded)

  const currentPageId = useCurrentPageId()
  const [focusedId, setFocusedId] = useState<string | null>(null)
  // State instead of a ref: the list appears only when the pages are loaded, and has to be measured then.
  const [list, setList] = useState<HTMLDivElement | null>(null)
  const [scrollMargin, setScrollMargin] = useState(0)

  // The tree shares the sidebar's scroll area with sections above it, so the virtualiser needs its offset.
  useLayoutEffect(() => {
    const scroller = scrollRef.current
    if (!scroller || !list) return
    const measure = () => {
      const offset = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
      setScrollMargin((m) => (Math.abs(m - offset) > 0.5 ? offset : m))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(scroller.firstElementChild ?? scroller)
    return () => observer.disconnect()
  }, [scrollRef, list])

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    scrollMargin,
    getItemKey: (index) => {
      const row = rows[index]!
      return row.kind === 'node' ? row.node.id : `loading:${row.parentId}`
    },
  })

  const nodeRows = rows.filter((r): r is Extract<TreeRow, { kind: 'node' }> => r.kind === 'node')
  const tabStop =
    (focusedId && nodeRows.some((r) => r.node.id === focusedId) && focusedId) ||
    (currentPageId && nodeRows.some((r) => r.node.id === currentPageId) && currentPageId) ||
    nodeRows[0]?.node.id ||
    null

  const pendingFocus = useRef<string | null>(null)
  /** The row with the keyboard focus. If it is drawn anew, the browser drops the focus and nobody tells us. */
  const focused = useRef<string | null>(null)
  const onRowFocus = useCallback((id: string) => {
    focused.current = id
    setFocusedId(id)
  }, [])
  const focusRow = (id: string) => {
    const index = rows.findIndex((r) => r.kind === 'node' && r.node.id === id)
    if (index < 0) return
    setFocusedId(id)
    pendingFocus.current = id
    // Not `virtualizer.scrollToIndex`: for the last row it goes to the end of the scroll area, and there are other
    // spaces below this one.
    const scroller = scrollRef.current
    if (!scroller) return
    const top = scrollMargin + index * ROW_HEIGHT
    if (top < scroller.scrollTop) scroller.scrollTop = top
    else if (top + ROW_HEIGHT > scroller.scrollTop + scroller.clientHeight)
      scroller.scrollTop = top + ROW_HEIGHT - scroller.clientHeight
  }
  useEffect(() => {
    const id = pendingFocus.current ?? (document.activeElement === document.body ? focused.current : null)
    if (!id) return
    const element = list?.querySelector<HTMLElement>(`[data-node-id="${id}"]`)
    if (element) {
      pendingFocus.current = null
      element.focus({ preventScroll: true })
    }
  })

  const keyboard = useTreeKeyboard({ nodeRows, focusRow, setExpanded })
  const hintId = useId()

  if (root.isPending) {
    return (
      <div className="tp-tree-skeleton" role="status" aria-busy="true" aria-label={t('tree.loadingChildren')}>
        {[70, 55, 80, 45].map((w) => (
          <Skeleton key={w} h={12} w={`${w}%`} radius="sm" my={9} ml={26} />
        ))}
      </div>
    )
  }
  if (root.isError && !root.data) {
    return (
      <Text fz="xs" c="red" px="md" py={6}>
        {t('errors.generic')}
      </Text>
    )
  }
  if (rows.length === 0) return <EmptySpace spaceId={spaceId} />

  return (
    <>
      {/* Outside the tree: a tree may only contain tree items. */}
      <VisuallyHidden id={hintId}>{t('tree.dragHint')}</VisuallyHidden>
      <div
        ref={setList}
        role="tree"
        aria-label={t('tree.label', { space: spaceName })}
        aria-describedby={hintId}
        className="tp-tree"
        style={{ height: virtualizer.getTotalSize(), position: 'relative' }}
        onKeyDown={keyboard}
        onBlur={() => {
          focused.current = null
        }}
      >
        {virtualizer.getVirtualItems().map((item) => {
          const row = rows[item.index]!
          const style = { transform: `translateY(${item.start - scrollMargin}px)` }
          if (row.kind === 'loading') {
            return (
              <div key={item.key} className="tp-tree-row tp-tree-loading" style={style} aria-hidden>
                <Skeleton h={10} w="50%" radius="sm" ml={26 + row.depth * INDENT} />
              </div>
            )
          }
          return (
            <TreeItem
              key={item.key}
              row={row}
              style={style}
              active={row.node.id === currentPageId}
              tabbable={row.node.id === tabStop}
              onFocus={onRowFocus}
            />
          )
        })}
      </div>
    </>
  )
}

function EmptySpace({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation()
  const create = useCreatePage()
  return (
    <button type="button" className="tp-tree-empty" onClick={() => void create({ spaceId, parentId: null })}>
      <Plus size={14} />
      <span>{t('tree.emptyHint')}</span>
    </button>
  )
}

interface KeyboardInput {
  nodeRows: Extract<TreeRow, { kind: 'node' }>[]
  focusRow(id: string): void
  setExpanded(id: string, expanded: boolean): void
}

/**
 * Keys of the WAI-ARIA tree pattern, plus page actions: Enter opens, F2 renames, Delete moves to the trash, and
 * Alt+Shift+arrows move the page (up, down, into the page above, out of the parent).
 */
function useTreeKeyboard({ nodeRows, focusRow, setExpanded }: KeyboardInput) {
  const navigate = useNavigate()
  const client = useQueryClient()
  const move = useMovePage()
  const remove = useDeletePage()
  const setRenaming = useTreeState((s) => s.setRenaming)

  return (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    const id = target.getAttribute('data-node-id')
    if (!id) return
    const index = nodeRows.findIndex((r) => r.node.id === id)
    const row = nodeRows[index]
    if (!row) return
    const { node } = row
    const siblings = client.getQueryData<TreeNode[]>(keys.children(node.spaceId, node.parentId)) ?? []
    const at = siblings.findIndex((n) => n.id === node.id)
    const canEdit = roleAtLeast(node.role, 'edit')

    if (event.altKey && event.shiftKey && canEdit) {
      const previous = siblings[at - 1]
      const next = siblings[at + 1]
      let handled = true
      if (event.key === 'ArrowUp' && previous)
        void move(node, { spaceId: node.spaceId, parentId: node.parentId, before: previous.id })
      else if (event.key === 'ArrowDown' && next)
        void move(node, { spaceId: node.spaceId, parentId: node.parentId, after: next.id })
      else if (event.key === 'ArrowRight' && previous && previous.kind === 'page')
        void move(node, { spaceId: node.spaceId, parentId: previous.id })
      else if (event.key === 'ArrowLeft' && node.parentId) {
        const parent = nodeRows.find((r) => r.node.id === node.parentId)?.node
        if (parent) void move(node, { spaceId: node.spaceId, parentId: parent.parentId, after: parent.id })
      } else handled = false
      if (handled) {
        event.preventDefault()
        requestAnimationFrame(() => focusRow(node.id))
      }
      return
    }

    switch (event.key) {
      case 'ArrowDown':
        if (nodeRows[index + 1]) focusRow(nodeRows[index + 1]!.node.id)
        break
      case 'ArrowUp':
        if (nodeRows[index - 1]) focusRow(nodeRows[index - 1]!.node.id)
        break
      case 'Home':
        if (nodeRows[0]) focusRow(nodeRows[0].node.id)
        break
      case 'End':
        if (nodeRows.length) focusRow(nodeRows[nodeRows.length - 1]!.node.id)
        break
      case 'ArrowRight':
        if (node.hasChildren && !row.expanded) setExpanded(node.id, true)
        else if (row.expanded && nodeRows[index + 1]?.node.parentId === node.id) focusRow(nodeRows[index + 1]!.node.id)
        break
      case 'ArrowLeft':
        if (row.expanded) setExpanded(node.id, false)
        else if (node.parentId && nodeRows.some((r) => r.node.id === node.parentId)) focusRow(node.parentId)
        break
      case 'Enter':
        if (event.ctrlKey || event.metaKey) return
        navigate(pagePath(node.id, node.title))
        break
      case 'F2':
        if (canEdit) setRenaming(node.id)
        break
      case 'Delete':
        if (canEdit) void remove(node)
        break
      default:
        return
    }
    event.preventDefault()
  }
}

interface ItemProps {
  row: Extract<TreeRow, { kind: 'node' }>
  style: React.CSSProperties
  active: boolean
  tabbable: boolean
  onFocus(id: string): void
}

const TreeItem = memo(function TreeItem({ row, style, active, tabbable, onFocus }: ItemProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { node, depth, expanded } = row
  const setExpanded = useTreeState((s) => s.setExpanded)
  const renaming = useTreeState((s) => s.renamingId === node.id)
  const setRenaming = useTreeState((s) => s.setRenaming)
  const create = useCreatePage()
  const update = useUpdatePage()
  const [menuOpen, setMenuOpen] = useState(false)
  const [iconOpen, setIconOpen] = useState(false)
  const canEdit = roleAtLeast(node.role, 'edit')

  const drag = useDraggable({ id: node.id, data: { type: 'node', node }, disabled: !canEdit || renaming })
  const drop = useDroppable({ id: node.id, data: { type: 'node', node } })
  const indicator = useDragState((s) => (s.indicator?.overId === node.id ? s.indicator.position : null))
  const ref = useCallback(
    (element: HTMLAnchorElement | null) => {
      drag.setNodeRef(element)
      drop.setNodeRef(element)
    },
    [drag.setNodeRef, drop.setNodeRef],
  )

  const title = node.title || t('common.untitled')
  const href = pagePath(node.id, node.title)
  // The row is a tree item, not dnd-kit's generic button; and dragging being off while renaming must not mark the
  // whole row as disabled for assistive technology.
  const { role: _role, tabIndex: _tabIndex, 'aria-disabled': _disabled, ...dragAttributes } = drag.attributes

  return (
    <a
      ref={ref}
      href={href}
      role="treeitem"
      aria-level={depth + 1}
      aria-setsize={row.siblings}
      aria-posinset={row.position + 1}
      aria-expanded={node.hasChildren ? expanded : undefined}
      aria-selected={active}
      aria-current={active ? 'page' : undefined}
      aria-label={title}
      tabIndex={tabbable ? 0 : -1}
      data-node-id={node.id}
      data-testid="tree-item"
      data-title={node.title}
      className="tp-tree-row"
      data-active={active || undefined}
      data-dragging={drag.isDragging || undefined}
      data-drop={indicator ?? undefined}
      data-menu-open={menuOpen || undefined}
      style={{ ...style, '--depth': depth } as React.CSSProperties}
      onFocus={() => onFocus(node.id)}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || renaming) return
        event.preventDefault()
        navigate(href)
      }}
      onContextMenu={(event) => {
        // Right click (a long press on phones) opens the page's menu. With Shift the browser's own menu appears.
        if (event.shiftKey || renaming) return
        event.preventDefault()
        setMenuOpen(true)
      }}
      onKeyDown={(event) => {
        if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
          event.preventDefault()
          setMenuOpen(true)
        }
      }}
      {...dragAttributes}
      {...drag.listeners}
    >
      <span className="tp-tree-indent" style={{ width: depth * INDENT }} />
      <span
        className="tp-tree-chevron"
        data-expanded={expanded || undefined}
        data-hidden={!node.hasChildren || undefined}
        aria-hidden
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          if (node.hasChildren) setExpanded(node.id, !expanded)
        }}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <ChevronRight size={14} strokeWidth={2} />
      </span>
      {iconOpen ? (
        <IconPicker
          opened
          onChange={setIconOpen}
          hasIcon={Boolean(node.icon)}
          onPick={(icon) => void update(node.id, { icon }).catch(notifyError)}
        >
          <span className="tp-tree-icon">
            <PageIcon icon={node.icon} kind={node.kind} />
          </span>
        </IconPicker>
      ) : (
        <span className="tp-tree-icon">
          <PageIcon icon={node.icon} kind={node.kind} />
        </span>
      )}
      {renaming ? (
        <RenameInput
          initial={node.title}
          onDone={(value, byKey) => {
            setRenaming(null)
            if (value !== null) {
              // Sent again until the server has it, and kept for copying if it refuses, like a title typed on the page.
              typeTitle(node.id, value, (title, key) =>
                update(node.id, { title }, { keepOn: (error) => !isRefusal(error), key }),
              )
              void saveTitle(node.id)
            }
            if (!byKey) return
            requestAnimationFrame(() =>
              document.querySelector<HTMLElement>(`[data-node-id="${node.id}"]`)?.focus({ preventScroll: true }),
            )
          }}
        />
      ) : (
        <span className="tp-tree-title" data-untitled={!node.title || undefined}>
          {title}
        </span>
      )}
      {node.restricted && (
        <Tooltip label={t('tree.restricted')}>
          <Lock size={12} className="tp-tree-lock" aria-label={t('tree.restricted')} />
        </Tooltip>
      )}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: only keeps events of the buttons from reaching the row */}
      <span
        className="tp-tree-actions"
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
        }}
        // Keys on the buttons belong to them, not to the tree's navigation.
        onKeyDown={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <Menu opened={menuOpen} onChange={setMenuOpen} position="bottom-start" width={240} withinPortal>
          <Menu.Target>
            <ActionIcon
              size={22}
              variant="subtle"
              color="gray"
              tabIndex={-1}
              aria-label={`${t('tree.options')}: ${node.title || t('common.untitled')}`}
              data-testid="tree-item-menu"
            >
              <MoreHorizontal size={15} />
            </ActionIcon>
          </Menu.Target>
          <Menu.Dropdown>
            <PageMenuItems
              node={node}
              onRename={() => setRenaming(node.id)}
              onIcon={() => setTimeout(() => setIconOpen(true), 0)}
            />
          </Menu.Dropdown>
        </Menu>
        {canEdit && node.kind === 'page' && (
          <Tooltip label={t('tree.addChild')}>
            <ActionIcon
              size={22}
              variant="subtle"
              color="gray"
              tabIndex={-1}
              aria-label={`${t('tree.addChild')}: ${node.title || t('common.untitled')}`}
              data-testid="tree-item-add"
              onClick={() => void create({ spaceId: node.spaceId, parentId: node.id })}
            >
              <Plus size={15} />
            </ActionIcon>
          </Tooltip>
        )}
      </span>
    </a>
  )
})

function RenameInput({
  initial,
  onDone,
}: {
  initial: string
  /** Null: nothing was changed. `byKey`: the person is still at this place. */
  onDone(value: string | null, byKey: boolean): void
}) {
  const { t } = useTranslation()
  /** Somebody else may rename the page meanwhile. Who has typed nothing does not undo that. */
  const [before] = useState(initial)
  const [value, setValue] = useState(initial)
  const done = useRef(false)
  const finish = (result: string, byKey = false) => {
    if (done.current) return
    done.current = true
    const title = result.trim()
    onDone(title === before ? null : title, byKey)
  }
  // A long tree does not keep what is scrolled out of sight.
  useGone(() => finish(value))
  return (
    <input
      // biome-ignore lint/a11y/noAutofocus: renaming starts on request, the field must take the focus
      autoFocus
      className="tp-tree-rename"
      aria-label={t('tree.rename')}
      value={value}
      maxLength={2000}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setValue(e.currentTarget.value)}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter') finish(value, true)
        if (e.key === 'Escape') finish(before, true)
      }}
      onBlur={() => finish(value)}
    />
  )
}

/** Drop zone on a space header: drops there land at the end of the space's top level. */
export function useSpaceDrop(spaceId: string) {
  const drop = useDroppable({ id: `space:${spaceId}`, data: { type: 'space', spaceId } })
  const highlighted = useDragState((s) => s.indicator?.overId === `space:${spaceId}`)
  return { ref: drop.setNodeRef, highlighted }
}
