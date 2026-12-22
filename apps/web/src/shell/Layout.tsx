import { useHotkeys, useMediaQuery } from '@mantine/hooks'
import { Suspense, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Outlet } from 'react-router'
import { Drawer } from '../lib/Modal.tsx'
import { closeMenus } from '../lib/topmost.ts'
import { SearchDialog } from '../search/SearchDialog.tsx'
import { TrashDialog } from '../trash/TrashDialog.tsx'
import { MoveDialog } from '../tree/MoveDialog.tsx'
import { ConnectionBanner } from './ConnectionBanner.tsx'
import { PageSkeleton } from './PageSkeleton.tsx'
import { Sidebar } from './Sidebar.tsx'
import { SidebarResizer } from './SidebarResizer.tsx'
import { SidePanelSlotContext } from './side-panel-slot.tsx'
import { LeaveGuard, UnsentBanner } from './UnsentWork.tsx'
import { useUi } from './ui-store.ts'
import { usePlace } from './useCurrentPageId.ts'

export const PHONE_QUERY = '(max-width: 48em)'

/** Sidebar plus content area. On phones the sidebar becomes a drawer. */
export function Layout() {
  const { t } = useTranslation()
  const isPhone = useMediaQuery(PHONE_QUERY, false, { getInitialValueInEffect: false })
  const { sidebarWidth, sidebarCollapsed, drawerOpen, setDrawerOpen, setSidebarCollapsed, openDialog } = useUi()
  const place = usePlace()
  const [sidePanelSlot, setSidePanelSlot] = useState<HTMLElement | null>(null)

  // Navigating closes the drawer on phones, so the chosen page becomes visible.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on every navigation on purpose
  useEffect(() => setDrawerOpen(false), [place, setDrawerOpen])

  const search = () => closeMenus(() => openDialog('search'))
  useHotkeys(
    [
      ['mod+K', search],
      ['mod+P', search],
      ['mod+backslash', () => (isPhone ? setDrawerOpen(!drawerOpen) : setSidebarCollapsed(!sidebarCollapsed))],
    ],
    [],
  )

  const showSidebar = !isPhone && !sidebarCollapsed
  return (
    <div className="tp-app" style={{ '--tp-sidebar-width': `${sidebarWidth}px` } as React.CSSProperties}>
      <a href="#tp-main" className="tp-skip-link">
        {t('app.skipToContent')}
      </a>
      {showSidebar && (
        <aside className="tp-sidebar" aria-label={t('nav.sidebar')}>
          <Sidebar />
          <SidebarResizer />
        </aside>
      )}
      {isPhone && (
        <Drawer.Root opened={drawerOpen} onClose={() => setDrawerOpen(false)} size="min(85%, 340px)" padding={0}>
          <Drawer.Overlay />
          <Drawer.Content className="tp-drawer-content" aria-label={t('nav.sidebar')}>
            <Drawer.Body className="tp-drawer-body">
              <Sidebar />
            </Drawer.Body>
          </Drawer.Content>
        </Drawer.Root>
      )}
      <div className="tp-main-column">
        <ConnectionBanner />
        <UnsentBanner />
        <div className="tp-main-row">
          <main id="tp-main" className="tp-main" tabIndex={-1}>
            <SidePanelSlotContext value={sidePanelSlot}>
              <Suspense fallback={<PageSkeleton />}>
                <Outlet />
              </Suspense>
            </SidePanelSlotContext>
          </main>
          {/* Side panels of the page (comments, versions) are placed here, beside the scrolling content. */}
          <div ref={setSidePanelSlot} className="tp-side-slot" />
        </div>
      </div>
      <SearchDialog />
      <TrashDialog />
      <MoveDialog />
      <LeaveGuard />
    </div>
  )
}
