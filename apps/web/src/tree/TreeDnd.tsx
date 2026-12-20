import {
  type CollisionDetection,
  DndContext,
  DragOverlay,
  type DragStartEvent,
  type Over,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import { useQueryClient } from '@tanstack/react-query'
import type { TreeNode } from '@twigpage/schema/api'
import { type ReactNode, useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { create } from 'zustand'
import { PageIcon } from '../lib/PageIcon.tsx'
import { parentInTree, useMovePage } from './actions.tsx'
import { type DropPosition, dropTarget, isInside } from './flatten.ts'
import { useTreeState } from './tree-state.ts'

export interface DropIndicator {
  overId: string
  position: DropPosition
  /** The row or space header itself: a drop goes where the line was drawn. */
  over: DropData
}

/** What is being dragged and where it would land. Rows read it to draw the drop line. */
export const useDragState = create<{ active: TreeNode | null; indicator: DropIndicator | null }>(() => ({
  active: null,
  indicator: null,
}))

/** Data attached to droppables. A space header accepts drops at the top level of its space. */
export type DropData = { type: 'node'; node: TreeNode } | { type: 'space'; spaceId: string }

const EXPAND_DELAY = 650

/**
 * Dragging with mouse or pen. A finger on the tree scrolls; with dragging as well, a slightly crooked swipe would move
 * a page. On phones "Move to…" in the page's menu does it.
 */
class MouseOrPenSensor extends PointerSensor {
  static override activators: typeof PointerSensor.activators = [
    {
      eventName: 'onPointerDown',
      handler: ({ nativeEvent: event }) => event.isPrimary && event.button === 0 && event.pointerType !== 'touch',
    },
  ]
}

/** Pointer position within a row decides: upper quarter before, lower quarter after, middle inside. */
export function positionInRow(pointerY: number, top: number, height: number, canNest: boolean): DropPosition {
  const ratio = (pointerY - top) / height
  if (!canNest) return ratio < 0.5 ? 'before' : 'after'
  if (ratio < 0.25) return 'before'
  if (ratio > 0.75) return 'after'
  return 'inside'
}

export function TreeDnd({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  const move = useMovePage()
  const setExpanded = useTreeState((s) => s.setExpanded)
  const expandTimer = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null)
  const sensors = useSensors(useSensor(MouseOrPenSensor, { activationConstraint: { distance: 6 } }))

  // The real pointer position during a drag. dnd-kit's own numbers (activator position plus delta, rectangles measured
  // at the start) are wrong as soon as the sidebar scrolls or somebody else adds a page further up, and the page would
  // land beside the intended row.
  const pointer = useRef({ x: 0, y: 0 })
  const trackPointer = useCallback((event: PointerEvent) => {
    pointer.current = { x: event.clientX, y: event.clientY }
  }, [])
  const underPointer = useCallback<CollisionDetection>(({ droppableContainers }) => {
    const targets = new Map(
      droppableContainers.map((container) => [container.node.current as Element | null, container]),
    )
    const { x, y } = pointer.current
    const element = document.elementsFromPoint(x, y).find((candidate) => targets.has(candidate))
    return element ? [{ id: targets.get(element)!.id }] : []
  }, [])
  useEffect(() => () => window.removeEventListener('pointermove', trackPointer, { capture: true }), [trackPointer])

  const clearExpandTimer = () => {
    if (expandTimer.current) clearTimeout(expandTimer.current.timer)
    expandTimer.current = null
  }

  const onDragStart = (event: DragStartEvent) => {
    const data = event.active.data.current as DropData | undefined
    if (data?.type === 'node') useDragState.setState({ active: data.node, indicator: null })
    trackPointer(event.activatorEvent as PointerEvent)
    // Capture on window runs before dnd-kit's own listener, so the position is current when it reports the move.
    window.addEventListener('pointermove', trackPointer, { capture: true, passive: true })
  }

  // Called for every move and, with `onDragOver`, when the row under the pointer changes. A move alone still reports the
  // row of the move before, so a quick jump of the mouse would show nothing, or the wrong row, until the next one.
  const showTarget = ({ over }: { over: Over | null }) => {
    const active = useDragState.getState().active
    if (!active || !over) {
      useDragState.setState({ indicator: null })
      clearExpandTimer()
      return
    }
    const data = over.data.current as DropData | undefined
    if (data?.type === 'space') {
      useDragState.setState({ indicator: { overId: `space:${data.spaceId}`, position: 'inside', over: data } })
      clearExpandTimer()
      return
    }
    if (data?.type !== 'node') return
    const node = data.node
    // A page cannot go into itself or below itself.
    if (isInside(active.id, node.id, (id) => parentInTree(client, id))) {
      useDragState.setState({ indicator: null })
      clearExpandTimer()
      return
    }
    const row =
      document.querySelector(`[role="tree"] [data-node-id="${node.id}"]`)?.getBoundingClientRect() ?? over.rect
    const canNest = node.role === 'edit' || node.role === 'full'
    const position = positionInRow(pointer.current.y, row.top, row.height, canNest && node.kind === 'page')
    const current = useDragState.getState().indicator
    if (current?.overId !== node.id || current.position !== position)
      useDragState.setState({ indicator: { overId: node.id, position, over: data } })

    if (position === 'inside' && node.hasChildren && !useTreeState.getState().expanded.has(node.id)) {
      if (expandTimer.current?.id !== node.id) {
        clearExpandTimer()
        expandTimer.current = { id: node.id, timer: setTimeout(() => setExpanded(node.id, true), EXPAND_DELAY) }
      }
    } else clearExpandTimer()
  }

  const finish = () => {
    window.removeEventListener('pointermove', trackPointer, { capture: true })
    clearExpandTimer()
    useDragState.setState({ active: null, indicator: null })
  }

  const onDragEnd = () => {
    const { active, indicator } = useDragState.getState()
    finish()
    if (!active || !indicator) return
    const data = indicator.over
    if (data.type === 'space') {
      void move(active, { spaceId: data.spaceId, parentId: null })
      return
    }
    if (data.node.id === active.id) return
    const target = dropTarget(data.node, indicator.position)
    // Dropping right where it already is changes nothing.
    if (target.parentId === active.parentId && (target.after === active.id || target.before === active.id)) return
    void move(active, target)
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={underPointer}
      onDragStart={onDragStart}
      onDragMove={showTarget}
      onDragOver={showTarget}
      onDragEnd={onDragEnd}
      onDragCancel={finish}
      accessibility={{ screenReaderInstructions: { draggable: '' } }}
    >
      {children}
      <DragOverlay dropAnimation={null}>
        <DragPreview />
      </DragOverlay>
    </DndContext>
  )
}

function DragPreview() {
  const { t } = useTranslation()
  const active = useDragState((s) => s.active)
  if (!active) return null
  return (
    <div className="tp-drag-preview">
      <PageIcon icon={active.icon} kind={active.kind} />
      <span>{active.title || t('common.untitled')}</span>
    </div>
  )
}
