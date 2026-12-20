import { ActionIcon, Avatar, Badge, Menu, Skeleton, Text, Tooltip, UnstyledButton, VisuallyHidden } from '@mantine/core'
import { useQueries, useQuery } from '@tanstack/react-query'
import { roleAtLeast, type Space } from '@twigpage/schema/api'
import {
  Bell,
  ChevronRight,
  ChevronsLeft,
  LogOut,
  Plus,
  Search,
  Settings,
  Shield,
  SquarePen,
  Trash2,
} from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useMatch, useNavigate } from 'react-router'
import { api } from '../api/client.ts'
import { queries } from '../api/queries.ts'
import { useCurrentUser } from '../app/current-user.ts'
import { modalsConfirm } from '../lib/confirm.tsx'
import { notifyError } from '../lib/notify.ts'
import { PageIcon } from '../lib/PageIcon.tsx'
import { pagePath } from '../lib/page-url.ts'
import { useRecentPages } from '../lib/recent.ts'
import { forgetUnsent, sentWithin } from '../lib/unsent.ts'
import { NotificationsPanel } from '../notifications/NotificationsPanel.tsx'
import { useCreatePage } from '../tree/actions.tsx'
import { PageTree, useSpaceDrop } from '../tree/PageTree.tsx'
import { TreeDnd } from '../tree/TreeDnd.tsx'
import { useTreeState } from '../tree/tree-state.ts'
import { useUi } from './ui-store.ts'
import { useCurrentPageId } from './useCurrentPageId.ts'

export function Sidebar() {
  const scrollRef = useRef<HTMLDivElement>(null)
  return (
    <div className="tp-sidebar-inner">
      <SidebarHeader />
      <QuickActions />
      <div className="tp-sidebar-scroll" ref={scrollRef}>
        <div>
          <TreeDnd>
            <Favorites />
            <Recent />
            <Spaces scrollRef={scrollRef} />
          </TreeDnd>
        </div>
      </div>
      <SidebarFooter />
    </div>
  )
}

function SidebarHeader() {
  const { t } = useTranslation()
  const me = useCurrentUser()
  const instance = useQuery(queries.instance()).data
  const setCollapsed = useUi((s) => s.setSidebarCollapsed)
  const setDrawer = useUi((s) => s.setDrawerOpen)
  const navigate = useNavigate()
  const signOut = async () => {
    // Asked before the session is gone: after that nothing could be sent any more.
    if (!(await sentWithin(3000))) {
      modalsConfirm({
        title: t('app.signOutUnsent.title'),
        message: t('app.signOutUnsent.text'),
        confirmLabel: t('auth.signOut'),
        danger: true,
        onConfirm: () => {
          forgetUnsent()
          return signOut()
        },
      })
      return
    }
    let redirectUrl: string | null
    try {
      redirectUrl = (await api.signOut()).redirectUrl
    } catch (error) {
      notifyError(error)
      return
    }
    // The provider may end its own session too; it then returns to the sign-in page.
    window.location.assign(redirectUrl ?? '/sign-in?reason=signed-out')
  }
  return (
    <div className="tp-sidebar-header">
      <Menu position="bottom-start" width={240}>
        <Menu.Target>
          <UnstyledButton className="tp-account-button" data-testid="account-menu">
            <VisuallyHidden>{t('nav.account')}</VisuallyHidden>
            <Avatar src={me.user.avatarUrl} size={24} radius="sm" variant="filled" color="accent" name={me.user.name}>
              {me.user.name.slice(0, 1)}
            </Avatar>
            <span className="tp-account-text">
              <Text fz="sm" fw={600} truncate>
                {instance?.name ?? ''}
              </Text>
              <Text fz={11} c="dimmed" truncate>
                {me.user.name}
              </Text>
            </span>
          </UnstyledButton>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Label>{me.email ?? me.user.name}</Menu.Label>
          <Menu.Item leftSection={<Settings size={15} />} onClick={() => navigate('/settings/profile')}>
            {t('nav.settings')}
          </Menu.Item>
          {me.isAdmin && (
            <Menu.Item leftSection={<Shield size={15} />} onClick={() => navigate('/admin/users')}>
              {t('nav.admin')}
            </Menu.Item>
          )}
          <Menu.Divider />
          <Menu.Item leftSection={<LogOut size={15} />} onClick={() => void signOut()} data-testid="sign-out">
            {t('auth.signOut')}
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
      <Tooltip label={t('nav.collapseSidebar')}>
        <ActionIcon
          variant="subtle"
          color="gray"
          className="tp-collapse-button"
          aria-label={t('nav.collapseSidebar')}
          onClick={() => {
            setCollapsed(true)
            setDrawer(false)
          }}
        >
          <ChevronsLeft size={17} />
        </ActionIcon>
      </Tooltip>
    </div>
  )
}

function QuickActions() {
  const { t } = useTranslation()
  const openDialog = useUi((s) => s.openDialog)
  const unread = useQuery(queries.notifications()).data?.unread ?? 0
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  return (
    <nav className="tp-quick" aria-label={t('nav.sidebar')}>
      <button type="button" className="tp-nav-item" onClick={() => openDialog('search')} data-testid="open-search">
        <Search size={16} strokeWidth={1.75} />
        <span>{t('nav.search')}</span>
        <kbd className="tp-kbd tp-nav-kbd">{navigator.platform.includes('Mac') ? '⌘K' : 'Ctrl K'}</kbd>
      </button>
      <NotificationsPanel opened={notificationsOpen} onChange={setNotificationsOpen}>
        <button
          type="button"
          className="tp-nav-item"
          onClick={() => setNotificationsOpen((o) => !o)}
          data-testid="open-notifications"
        >
          <Bell size={16} strokeWidth={1.75} />
          <span>{t('nav.notifications')}</span>
          {unread > 0 && (
            <>
              <Badge
                size="xs"
                circle={unread < 10}
                variant="filled"
                className="tp-nav-badge"
                data-testid="unread-count"
                aria-hidden
              >
                {unread > 99 ? '99+' : unread}
              </Badge>
              <VisuallyHidden>{t('notifications.unread', { count: unread })}</VisuallyHidden>
            </>
          )}
        </button>
      </NotificationsPanel>
      <NewPageButton />
    </nav>
  )
}

/**
 * Creates a page in the space somebody is working in: that of the open page or space, otherwise the first space they
 * may edit. The same button is on every space header, but only this one is always visible.
 */
function NewPageButton() {
  const { t } = useTranslation()
  const create = useCreatePage()
  const pageId = useCurrentPageId()
  const spaceInAddress = useMatch('/s/:spaceId')?.params.spaceId
  const spaces = useQuery(queries.spaces()).data ?? []
  const page = useQuery({ ...queries.page(pageId ?? ''), enabled: Boolean(pageId) }).data
  const editable = spaces.filter((s) => roleAtLeast(s.role, 'edit'))
  const here = page?.spaceId ?? spaceInAddress
  const space = editable.find((s) => s.id === here) ?? editable[0]
  if (!space) return null
  return (
    <Tooltip label={t('nav.newPageIn', { space: space.name })} position="right">
      <button
        type="button"
        className="tp-nav-item"
        onClick={() => void create({ spaceId: space.id, parentId: null })}
        data-testid="new-page-here"
      >
        <SquarePen size={16} strokeWidth={1.75} />
        <span>{t('nav.newPage')}</span>
      </button>
    </Tooltip>
  )
}

function SectionHeader({
  label,
  open,
  onToggle,
  children,
}: {
  label: string
  open: boolean
  onToggle(): void
  children?: React.ReactNode
}) {
  return (
    <div className="tp-section-header">
      <button type="button" className="tp-section-toggle" aria-expanded={open} onClick={onToggle}>
        <span>{label}</span>
        <ChevronRight size={12} className="tp-section-chevron" data-open={open || undefined} />
      </button>
      {children}
    </div>
  )
}

function useSectionOpen(key: string): [boolean, () => void] {
  const [open, setOpen] = useState(() => localStorage.getItem(`twigpage.section.${key}`) !== 'closed')
  return [
    open,
    () => {
      localStorage.setItem(`twigpage.section.${key}`, open ? 'closed' : 'open')
      setOpen(!open)
    },
  ]
}

function Favorites() {
  const { t } = useTranslation()
  const favorites = useQuery(queries.favorites())
  const [open, toggle] = useSectionOpen('favorites')
  const current = useCurrentPageId()
  if (!favorites.data?.length) return null
  return (
    <section className="tp-section" aria-label={t('nav.favorites')}>
      <SectionHeader label={t('nav.favorites')} open={open} onToggle={toggle} />
      {open && (
        <ul className="tp-flat-list">
          {favorites.data.map((page) => (
            <li key={page.id}>
              <Link
                to={pagePath(page.id, page.title)}
                className="tp-flat-item"
                data-active={page.id === current || undefined}
              >
                <span className="tp-flat-icon">
                  <PageIcon icon={page.icon} kind={page.kind} />
                </span>
                <span className="tp-tree-title">{page.title || t('common.untitled')}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function Recent() {
  const { t } = useTranslation()
  const pages = useRecentPages().pages
  const [open, toggle] = useSectionOpen('recent')
  // The way back to earlier pages. The open page itself is marked in the tree and would only repeat itself here.
  const current = useCurrentPageId()
  const shown = pages.filter((p) => p.id !== current).slice(0, 5)
  if (shown.length === 0) return null
  return (
    <section className="tp-section" aria-label={t('nav.recent')}>
      <SectionHeader label={t('nav.recent')} open={open} onToggle={toggle} />
      {open && (
        <ul className="tp-flat-list">
          {shown.map((page) => (
            <li key={page.id}>
              <Link to={pagePath(page.id, page.title)} className="tp-flat-item">
                <span className="tp-flat-icon">
                  <PageIcon icon={page.icon} kind={page.kind} />
                </span>
                <span className="tp-tree-title">{page.title || t('common.untitled')}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function Spaces({ scrollRef }: { scrollRef: React.RefObject<HTMLDivElement | null> }) {
  const { t } = useTranslation()
  const me = useCurrentUser()
  const spaces = useQuery(queries.spaces())
  const collapsed = useTreeState((s) => s.collapsedSpaces)
  // At the start the spaces appear together with their pages. If they came first, every row would move once more when
  // the pages arrive. Later, a space that is opened or added loads in its own place.
  const loading = useQueries({
    queries: (spaces.data ?? []).filter((s) => !collapsed.has(s.id)).map((s) => queries.children(s.id, null)),
    combine: (levels) => levels.some((level) => level.isPending),
  })
  const [shown, setShown] = useState(false)
  const ready = shown || (!spaces.isPending && !loading)
  if (ready && !shown) setShown(true)
  if (!ready) {
    return (
      <div className="tp-section">
        <Skeleton h={10} w={80} ml="md" my={12} radius="sm" />
        {[60, 75, 50].map((w) => (
          <Skeleton key={w} h={12} w={`${w}%`} radius="sm" my={9} ml={26} />
        ))}
      </div>
    )
  }
  if (!spaces.data) {
    return (
      <Text fz="xs" c="red" px="md" py="sm">
        {t('errors.generic')}
      </Text>
    )
  }
  if (spaces.data.length === 0) {
    return (
      <div className="tp-sidebar-empty">
        <Text fz="sm" fw={500}>
          {t('nav.noSpaces')}
        </Text>
        <Text fz="xs" c="dimmed">
          {me.isAdmin ? t('nav.noSpacesAdmin') : t('nav.noSpacesUser')}
        </Text>
        {me.isAdmin && (
          <Link to="/admin/spaces?new=1" className="tp-sidebar-empty-link">
            <Plus size={14} /> {t('nav.newSpace')}
          </Link>
        )}
      </div>
    )
  }
  return (
    <>
      {spaces.data.map((space) => (
        <SpaceSection key={space.id} space={space} scrollRef={scrollRef} />
      ))}
    </>
  )
}

function SpaceSection({ space, scrollRef }: { space: Space; scrollRef: React.RefObject<HTMLDivElement | null> }) {
  const { t } = useTranslation()
  const collapsed = useTreeState((s) => s.collapsedSpaces.has(space.id))
  const toggle = useTreeState((s) => s.toggleSpace)
  const create = useCreatePage()
  const drop = useSpaceDrop(space.id)
  const canCreate = roleAtLeast(space.role, 'edit')
  return (
    <section className="tp-section" aria-label={space.name} data-testid="space-section" data-space-id={space.id}>
      <div ref={drop.ref} className="tp-section-header" data-drop={drop.highlighted || undefined}>
        <button type="button" className="tp-section-toggle" aria-expanded={!collapsed} onClick={() => toggle(space.id)}>
          {space.icon && <span aria-hidden>{space.icon}</span>}
          <span className="tp-section-name">{space.name}</span>
          <ChevronRight size={12} className="tp-section-chevron" data-open={!collapsed || undefined} />
        </button>
        {canCreate && (
          <Tooltip label={t('nav.newPage')}>
            <ActionIcon
              size={22}
              variant="subtle"
              color="gray"
              className="tp-section-action"
              aria-label={`${t('nav.newPage')} (${space.name})`}
              data-testid="new-page"
              onClick={() => void create({ spaceId: space.id, parentId: null })}
            >
              <Plus size={15} />
            </ActionIcon>
          </Tooltip>
        )}
      </div>
      {!collapsed && <PageTree spaceId={space.id} spaceName={space.name} scrollRef={scrollRef} />}
    </section>
  )
}

function SidebarFooter() {
  const { t } = useTranslation()
  const me = useCurrentUser()
  const openDialog = useUi((s) => s.openDialog)
  return (
    <div className="tp-sidebar-footer">
      <button type="button" className="tp-nav-item" onClick={() => openDialog('trash')} data-testid="open-trash">
        <Trash2 size={16} strokeWidth={1.75} />
        <span>{t('nav.trash')}</span>
      </button>
      <Link to="/settings/profile" className="tp-nav-item">
        <Settings size={16} strokeWidth={1.75} />
        <span>{t('nav.settings')}</span>
      </Link>
      {me.isAdmin && (
        <Link to="/admin/users" className="tp-nav-item">
          <Shield size={16} strokeWidth={1.75} />
          <span>{t('nav.admin')}</span>
        </Link>
      )}
    </div>
  )
}
