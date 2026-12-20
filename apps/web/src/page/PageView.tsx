import { ActionIcon, Alert, Button, Group, Menu, Skeleton, Stack, Switch, Text, Tooltip } from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type Page, roleAtLeast } from '@twigpage/schema/api'
import { BadgeCheck, Bell, BellOff, EyeOff, MoreHorizontal, MoveHorizontal, Share2, Star } from 'lucide-react'
import { lazy, type ReactNode, Suspense, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { api } from '../api/client.ts'
import { hasCode } from '../api/errors.ts'
import { keys, queries } from '../api/queries.ts'
import { useCurrentUser } from '../app/current-user.ts'
import { LoadErrorPage, NoAccessPage, NotFoundPage } from '../app/StatusPages.tsx'
import { modalsConfirm } from '../lib/confirm.tsx'
import { notifyError } from '../lib/notify.ts'
import { pagePath } from '../lib/page-url.ts'
import { recordVisit, updateRecent } from '../lib/recent.ts'
import { useUnsentOn } from '../lib/unsent.ts'
import { ShareDialog } from '../share/ShareDialog.tsx'
import { PageSkeleton } from '../shell/PageSkeleton.tsx'
import { TopBar } from '../shell/TopBar.tsx'
import { PageMenuExtrasContext, TopBarSlotContext } from '../shell/top-bar-slot.tsx'
import { currentPageId } from '../shell/useCurrentPageId.ts'
import { useRestorePage, useSetFavorite, useUpdatePage } from '../tree/actions.tsx'
import { PageMenuItems } from '../tree/PageMenu.tsx'
import { useTreeState } from '../tree/tree-state.ts'
import { Backlinks } from './Backlinks.tsx'
import { PageHeader } from './PageHeader.tsx'
import { VerificationDialog } from './VerificationDialog.tsx'

// The editor and the database views are large; they load only when a page is opened.
const PageEditor = lazy(() => import('../editor/PageEditor.tsx').then((m) => ({ default: m.PageEditor })))
const DatabasePage = lazy(() => import('../databases/DatabasePage.tsx').then((m) => ({ default: m.DatabasePage })))
const RowProperties = lazy(() =>
  import('../databases/row/RowProperties.tsx').then((m) => ({ default: m.RowProperties })),
)

export function PageView({ pageId }: { pageId: string }) {
  const page = useQuery(queries.page(pageId))
  const client = useQueryClient()
  const gone = page.isError && (hasCode(page.error, 'not_found') || hasCode(page.error, 'forbidden'))
  useEffect(() => {
    if (gone) updateRecent(client, (list) => list.filter((p) => p.id !== pageId))
  }, [gone, client, pageId])

  // Access is gone, but something typed here is not saved: it stays on the screen until the person goes elsewhere, also
  // after they have copied it. If access comes back, the page starts again and what was typed is sent.
  const unsent = useUnsentOn(pageId)
  const [kept, setKept] = useState({ on: false, round: 0 })
  if (gone && unsent && page.data && !kept.on) setKept({ ...kept, on: true })
  if (page.isSuccess && kept.on) setKept({ on: false, round: kept.round + 1 })

  if (page.isPending) return <PageSkeleton />
  if (page.isError && !(gone && kept.on)) {
    if (hasCode(page.error, 'forbidden')) return <NoAccessPage pageId={pageId} />
    if (hasCode(page.error, 'not_found')) return <NotFoundPage pageId={pageId} />
    // A failed reload keeps the page it had. Closing the editor then would throw away what the person has typed and the
    // server has not received yet, in the very moment when the server cannot be reached.
    if (!page.data) return <LoadErrorPage error={page.error} onRetry={() => void page.refetch()} />
  }
  return page.data ? <LoadedPage key={kept.round} page={page.data} /> : null
}

function LoadedPage({ page }: { page: Page }) {
  const { t } = useTranslation()
  const spaces = useQuery(queries.spaces()).data
  const instance = useQuery(queries.instance()).data
  const client = useQueryClient()
  const expandAll = useTreeState((s) => s.expandAll)
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const [menuExtras, setMenuExtras] = useState<ReactNode>(null)
  const space = spaces?.find((s) => s.id === page.spaceId)

  const deleted = Boolean(page.deletedAt)
  useEffect(() => {
    if (!deleted) recordVisit(client, page.id)
  }, [client, page.id, deleted])

  // Opening a page reveals it in the tree.
  const ancestors = page.breadcrumbs.map((b) => b.id).join(',')
  useEffect(() => {
    if (ancestors) expandAll(ancestors.split(','))
  }, [ancestors, expandAll])

  useEffect(() => {
    const title = page.title || t('common.untitled')
    document.title = instance ? `${title} · ${instance.name}` : title
  }, [page.title, instance, t])

  const crumbs = [
    ...(space ? [{ label: space.name, to: `/s/${space.id}` }] : []),
    ...page.breadcrumbs.map((b) => ({
      label: b.title || t('common.untitled'),
      to: pagePath(b.id, b.title),
      icon: b.icon,
      // A row lies directly below its database.
      kind: b.id === page.databaseId ? ('database' as const) : ('page' as const),
    })),
    { label: page.title || t('common.untitled'), icon: page.icon, kind: page.kind },
  ]

  return (
    <div className="tp-page" data-testid="page-view" data-page-id={page.id} data-kind={page.kind}>
      <TopBar crumbs={crumbs}>
        <div ref={setSlot} className="tp-topbar-slot" />
        <PageActions page={page} menuExtras={menuExtras} />
      </TopBar>
      {page.deletedAt && <DeletedBanner page={page} />}
      <TopBarSlotContext value={slot}>
        <PageMenuExtrasContext value={setMenuExtras}>
          <PageHeader page={page} />
          <div className="tp-page-content" data-full-width={page.fullWidth || undefined}>
            {page.databaseId && (
              <Suspense fallback={null}>
                <RowProperties page={page} />
              </Suspense>
            )}
            <div className="tp-page-body" data-kind={page.kind}>
              <PageBody page={page} />
            </div>
            {!deleted && <Backlinks pageId={page.id} />}
          </div>
        </PageMenuExtrasContext>
      </TopBarSlotContext>
    </div>
  )
}

/**
 * The text or the table of a page. Pages in the trash cannot be read before they are restored; only somebody who had
 * the page open when it was moved there keeps what is on the screen. A restored page starts again with a new connection.
 */
function PageBody({ page }: { page: Page }) {
  const { t } = useTranslation()
  const deleted = Boolean(page.deletedAt)
  const [was, setWas] = useState({ deleted, opened: !deleted, restored: 0 })
  if (was.deleted !== deleted) setWas({ deleted, opened: true, restored: deleted ? was.restored : was.restored + 1 })
  if (deleted && !was.opened)
    return (
      <Text c="dimmed" className="tp-body-note" data-testid="page-in-trash">
        {t('page.deletedBody')}
      </Text>
    )
  return (
    <Suspense fallback={<BodySkeleton />}>
      {page.kind === 'database' ? (
        <DatabasePage key={was.restored} page={page} />
      ) : (
        <PageEditor key={was.restored} page={page} />
      )}
    </Suspense>
  )
}

function BodySkeleton() {
  return (
    <Stack gap="sm" className="tp-body-skeleton" aria-busy="true">
      <Skeleton h={14} radius="sm" />
      <Skeleton h={14} w="90%" radius="sm" />
      <Skeleton h={14} w="70%" radius="sm" />
    </Stack>
  )
}

function DeletedBanner({ page }: { page: Page }) {
  const { t } = useTranslation()
  const restore = useRestorePage()
  const navigate = useNavigate()
  const client = useQueryClient()
  const me = useCurrentUser()
  const canEdit = roleAtLeast(page.role, 'edit')
  return (
    <Alert color="red" variant="light" radius={0} className="tp-deleted-banner" role="status">
      <Group justify="center" gap="sm">
        <Text fz="sm">{t('page.deletedBanner')}</Text>
        {canEdit && (
          <Button size="compact-sm" variant="default" onClick={() => void restore(page.id, page.title)}>
            {t('page.restore')}
          </Button>
        )}
        {/* Versions and files go with the page, so the server lets only administrators do this. */}
        {me.isAdmin && (
          <Button
            size="compact-sm"
            variant="subtle"
            color="red"
            onClick={() =>
              modalsConfirm({
                title: t('trash.purgeConfirmTitle'),
                message: t('trash.purgeConfirm', { title: page.title || t('common.untitled') }),
                confirmLabel: t('trash.purge'),
                danger: true,
                onConfirm: async () => {
                  try {
                    await api.purge(page.id)
                    client.removeQueries({ queryKey: keys.page(page.id) })
                    if (currentPageId() === page.id) navigate('/', { replace: true })
                  } catch (error) {
                    notifyError(error)
                  }
                },
              })
            }
          >
            {t('page.deleteForever')}
          </Button>
        )}
      </Group>
    </Alert>
  )
}

function PageActions({ page, menuExtras }: { page: Page; menuExtras: ReactNode }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const setFavorite = useSetFavorite()
  const update = useUpdatePage()
  const [shareOpen, setShareOpen] = useState(false)
  const [verifyOpen, setVerifyOpen] = useState(false)
  const canEdit = roleAtLeast(page.role, 'edit')
  const starShown = useMediaQuery('(min-width: 36em)', true, { getInitialValueInEffect: false })

  const setWatching = async (on: boolean) => {
    client.setQueryData<Page>(keys.page(page.id), (p) => (p ? { ...p, watching: on } : p))
    try {
      await api.setWatching(page.id, on)
      notifications.show({ message: on ? t('page.watching') : t('page.notWatching'), autoClose: 2000 })
    } catch (error) {
      client.setQueryData<Page>(keys.page(page.id), (p) => (p ? { ...p, watching: !on } : p))
      notifyError(error)
    }
  }
  const toggle = (change: { fullWidth?: boolean; linkOnly?: boolean }) =>
    void update(page.id, change).catch(notifyError)

  return (
    <Group gap={4} wrap="nowrap">
      <Button
        variant="subtle"
        color="gray"
        size="compact-sm"
        leftSection={<Share2 size={15} />}
        onClick={() => setShareOpen(true)}
        data-testid="open-share"
        visibleFrom="xs"
      >
        {t('page.share')}
      </Button>
      <ActionIcon
        variant="subtle"
        color="gray"
        hiddenFrom="xs"
        aria-label={t('page.share')}
        onClick={() => setShareOpen(true)}
      >
        <Share2 size={17} />
      </ActionIcon>
      {/* On phones the star is in the menu, so the breadcrumbs keep some room. */}
      <Tooltip label={page.favorite ? t('page.unfavorite') : t('page.favorite')}>
        <ActionIcon
          visibleFrom="xs"
          variant="subtle"
          color={page.favorite ? 'yellow' : 'gray'}
          aria-label={page.favorite ? t('page.unfavorite') : t('page.favorite')}
          aria-pressed={page.favorite}
          onClick={() => void setFavorite(page, !page.favorite)}
          data-testid="toggle-favorite"
        >
          <Star size={17} fill={page.favorite ? 'currentColor' : 'none'} />
        </ActionIcon>
      </Tooltip>
      <Menu position="bottom-end" width={270} closeOnItemClick>
        <Menu.Target>
          <ActionIcon variant="subtle" color="gray" aria-label={t('page.moreActions')} data-testid="page-more">
            <MoreHorizontal size={18} />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown>
          {/* Not only hidden by style: the arrow keys stop at entries that nobody sees. */}
          {!starShown && (
            <Menu.Item
              leftSection={<Star size={15} fill={page.favorite ? 'currentColor' : 'none'} />}
              onClick={() => void setFavorite(page, !page.favorite)}
            >
              {page.favorite ? t('page.unfavorite') : t('page.favorite')}
            </Menu.Item>
          )}
          <Menu.Item
            leftSection={page.watching ? <BellOff size={15} /> : <Bell size={15} />}
            onClick={() => void setWatching(!page.watching)}
          >
            {page.watching ? t('page.unwatch') : t('page.watch')}
          </Menu.Item>
          {(canEdit || page.verification) && (
            <Menu.Item leftSection={<BadgeCheck size={15} />} onClick={() => setVerifyOpen(true)}>
              {page.verification ? t('verification.title') : t('verification.setUp')}
            </Menu.Item>
          )}
          {canEdit && (
            <>
              <Menu.Divider />
              {/* A database is always as wide as the window. */}
              {page.kind === 'page' && (
                <Menu.Item
                  closeMenuOnClick={false}
                  leftSection={<MoveHorizontal size={15} />}
                  rightSection={<MenuSwitch checked={page.fullWidth} label={t('page.fullWidth')} />}
                  onClick={() => toggle({ fullWidth: !page.fullWidth })}
                >
                  {t('page.fullWidth')}
                </Menu.Item>
              )}
              <Menu.Item
                closeMenuOnClick={false}
                leftSection={<EyeOff size={15} />}
                rightSection={<MenuSwitch checked={page.linkOnly} label={t('page.linkOnly')} />}
                onClick={() => toggle({ linkOnly: !page.linkOnly })}
              >
                {t('page.linkOnly')}
              </Menu.Item>
            </>
          )}
          {menuExtras ? (
            <>
              <Menu.Divider />
              {menuExtras}
            </>
          ) : null}
          <Menu.Divider />
          <PageMenuItems node={page} withCreate={false} />
        </Menu.Dropdown>
      </Menu>
      <ShareDialog page={page} opened={shareOpen} onClose={() => setShareOpen(false)} />
      <VerificationDialog page={page} opened={verifyOpen} onClose={() => setVerifyOpen(false)} />
    </Group>
  )
}

/** Shows a setting as on or off at the end of a menu item. The item is the control. */
function MenuSwitch({ checked, label }: { checked: boolean; label: string }) {
  return (
    <Switch size="xs" checked={checked} readOnly tabIndex={-1} aria-label={label} style={{ pointerEvents: 'none' }} />
  )
}
