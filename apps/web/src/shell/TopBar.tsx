import { ActionIcon, Menu, Tooltip } from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import type { PageKind } from '@twigpage/schema/api'
import { ChevronsRight, Menu as MenuIcon, MoreHorizontal } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { PageIcon } from '../lib/PageIcon.tsx'
import { PHONE_QUERY } from './Layout.tsx'
import { useUi } from './ui-store.ts'

export interface Crumb {
  label: string
  to?: string
  icon?: string | null
  /** A page shows the symbol of its kind when it has no icon. */
  kind?: PageKind
}

/** More than this many steps and the middle ones move into a menu: cut to a few letters each they say nothing. */
const MAX_CRUMBS = 4

/** The steps of the path: which ones are shown, and which ones are behind the "…" after the first. */
export function splitCrumbs<T>(crumbs: T[], isPhone: boolean): { first: T[]; hidden: T[]; rest: T[] } {
  // A phone has room for the open page only; everything above it is in the menu.
  if (isPhone) return { first: [], hidden: crumbs.slice(0, -1), rest: crumbs.slice(-1) }
  if (crumbs.length <= MAX_CRUMBS) return { first: crumbs, hidden: [], rest: [] }
  return { first: crumbs.slice(0, 1), hidden: crumbs.slice(1, -2), rest: crumbs.slice(-2) }
}

/** The bar above the content: sidebar button when needed, breadcrumbs, and the actions of the current screen. */
export function TopBar({ crumbs = [], children }: { crumbs?: Crumb[]; children?: ReactNode }) {
  const { t } = useTranslation()
  const isPhone = useMediaQuery(PHONE_QUERY, false, { getInitialValueInEffect: false })
  const collapsed = useUi((s) => s.sidebarCollapsed)
  const setCollapsed = useUi((s) => s.setSidebarCollapsed)
  const setDrawer = useUi((s) => s.setDrawerOpen)
  const { first, hidden, rest } = splitCrumbs(crumbs, isPhone)
  const step = (crumb: Crumb, index: number) => {
    const last = crumb === crumbs.at(-1)
    const content = (
      <>
        {(crumb.icon || crumb.kind) && <PageIcon icon={crumb.icon ?? null} kind={crumb.kind} size={14} />}
        <span className="tp-crumb-label">{crumb.label}</span>
      </>
    )
    return (
      <li key={`${index}:${crumb.to ?? ''}`} className="tp-crumb" data-last={last || undefined}>
        {crumb.to && !last ? (
          <Link to={crumb.to} className="tp-crumb-link" title={crumb.label}>
            {content}
          </Link>
        ) : (
          <span className="tp-crumb-link" aria-current={last ? 'page' : undefined}>
            {content}
          </span>
        )}
      </li>
    )
  }
  return (
    <header className="tp-topbar">
      {isPhone ? (
        <ActionIcon variant="subtle" color="gray" aria-label={t('nav.openMenu')} onClick={() => setDrawer(true)}>
          <MenuIcon size={18} />
        </ActionIcon>
      ) : (
        collapsed && (
          <Tooltip label={t('nav.expandSidebar')}>
            <ActionIcon
              variant="subtle"
              color="gray"
              aria-label={t('nav.expandSidebar')}
              onClick={() => setCollapsed(false)}
            >
              <ChevronsRight size={18} />
            </ActionIcon>
          </Tooltip>
        )
      )}
      <nav className="tp-breadcrumbs" aria-label={t('nav.breadcrumbs')}>
        <ol>
          {first.map(step)}
          {hidden.length > 0 && (
            <li className="tp-crumb tp-crumb-more">
              <Menu position="bottom-start" width={280}>
                <Menu.Target>
                  <ActionIcon variant="subtle" color="gray" size={26} aria-label={t('nav.morePath')}>
                    <MoreHorizontal size={16} />
                  </ActionIcon>
                </Menu.Target>
                <Menu.Dropdown>
                  {hidden.map((crumb, index) => (
                    <Menu.Item
                      // biome-ignore lint/suspicious/noArrayIndexKey: breadcrumbs are positional
                      key={index}
                      component={Link}
                      to={crumb.to ?? ''}
                      leftSection={
                        crumb.icon || crumb.kind ? (
                          <PageIcon icon={crumb.icon ?? null} kind={crumb.kind} size={15} />
                        ) : null
                      }
                    >
                      <span className="tp-menu-text">{crumb.label}</span>
                    </Menu.Item>
                  ))}
                </Menu.Dropdown>
              </Menu>
            </li>
          )}
          {rest.map(step)}
        </ol>
      </nav>
      <div className="tp-topbar-actions">{children}</div>
    </header>
  )
}
