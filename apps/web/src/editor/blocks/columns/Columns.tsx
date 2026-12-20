import type { ReactCustomBlockFrameProps } from '@blocknote/react'
import type { ownBlockSpecs } from '@twigpage/schema/editor'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { normaliseWidth, resizePair, shares } from './widths.ts'
import './columns.css'

export function ColumnListFrame({ slotRef }: ReactCustomBlockFrameProps<typeof ownBlockSpecs.columnList.config>) {
  return <div className="tp-columns" data-testid="column-list" ref={slotRef} />
}

const KEY_STEP_PX = 24

export function ColumnFrame({
  block,
  editor,
  slotRef,
}: ReactCustomBlockFrameProps<typeof ownBlockSpecs.column.config>) {
  const { t } = useTranslation()
  const root = useRef<HTMLDivElement>(null)
  const width = normaliseWidth(block.props.width)

  /** The column itself, its right neighbour and the widths of all columns of the row. */
  const siblings = () => {
    const parent = editor.getParentBlock(block.id)
    const columns = parent?.children ?? []
    const index = columns.findIndex((column) => column.id === block.id)
    return { columns, index, widths: columns.map((column) => normaliseWidth(column.props['width'])) }
  }

  const commit = (deltaPx: number) => {
    const row = root.current?.parentElement
    const { columns, index, widths } = siblings()
    if (!row || index < 0 || index >= columns.length - 1) return
    const next = resizePair(widths, index, deltaPx, row.getBoundingClientRect().width)
    editor.transact(() => {
      editor.updateBlock(columns[index]!, { props: { width: next[index]! } })
      editor.updateBlock(columns[index + 1]!, { props: { width: next[index + 1]! } })
    })
  }

  const startDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!editor.isEditable) return
    event.preventDefault()
    const handle = event.currentTarget
    const row = root.current?.parentElement
    const own = root.current
    const neighbour = own?.nextElementSibling as HTMLElement | null
    const { index, widths } = siblings()
    if (!row || !own || !neighbour || index < 0) return
    handle.setPointerCapture(event.pointerId)
    const startX = event.clientX
    const rowPx = row.getBoundingClientRect().width
    let delta = 0
    const move = (moveEvent: PointerEvent) => {
      delta = moveEvent.clientX - startX
      // Shown at once, written to the document when the pointer is released.
      const preview = resizePair(widths, index, delta, rowPx)
      own.style.flexGrow = String(preview[index])
      neighbour.style.flexGrow = String(preview[index + 1])
    }
    const end = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', end)
      handle.removeEventListener('pointercancel', end)
      own.style.flexGrow = ''
      neighbour.style.flexGrow = ''
      if (delta !== 0) commit(delta)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  }

  const { widths, index } = siblings()
  const percent = index >= 0 ? (shares(widths)[index] ?? 50) : 50
  return (
    <div className="tp-column" ref={root} style={{ flexGrow: width }} data-testid="column">
      <div className="tp-column-content" ref={slotRef} />
      {editor.isEditable ? (
        // biome-ignore lint/a11y/useSemanticElements: a focusable splitter (WAI-ARIA window splitter); <hr> cannot take focus or keys
        <div
          className="tp-column-resize"
          contentEditable={false}
          role="separator"
          aria-orientation="vertical"
          aria-label={t('editor.blocks.columns.resize')}
          aria-valuenow={percent}
          aria-valuemin={10}
          aria-valuemax={90}
          tabIndex={0}
          onPointerDown={startDrag}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault()
              commit(event.key === 'ArrowLeft' ? -KEY_STEP_PX : KEY_STEP_PX)
            }
          }}
          data-testid="column-resize"
        />
      ) : null}
    </div>
  )
}
