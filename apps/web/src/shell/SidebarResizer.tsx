import { useTranslation } from 'react-i18next'
import { SIDEBAR_MAX, SIDEBAR_MIN, useUi } from './ui-store.ts'

/** Drag handle on the sidebar's edge. Also works with arrow keys; double click collapses. */
export function SidebarResizer() {
  const { t } = useTranslation()
  const { sidebarWidth, setSidebarWidth, setSidebarCollapsed } = useUi()

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = sidebarWidth
    const target = event.currentTarget
    target.setPointerCapture(event.pointerId)
    document.body.classList.add('tp-resizing')
    const move = (e: PointerEvent) => setSidebarWidth(startWidth + e.clientX - startX)
    const up = () => {
      document.body.classList.remove('tp-resizing')
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', up)
      target.removeEventListener('pointercancel', up)
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', up)
    target.addEventListener('pointercancel', up)
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowLeft') setSidebarWidth(sidebarWidth - 16)
    else if (event.key === 'ArrowRight') setSidebarWidth(sidebarWidth + 16)
    else return
    event.preventDefault()
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: a vertical splitter has no native element
    <div
      className="tp-sidebar-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label={t('nav.resizeSidebar')}
      aria-valuenow={sidebarWidth}
      aria-valuemin={SIDEBAR_MIN}
      aria-valuemax={SIDEBAR_MAX}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={() => setSidebarCollapsed(true)}
    />
  )
}
