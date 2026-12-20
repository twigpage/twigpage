import { Button, Skeleton, Stack, Text } from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'
import type { Database, View } from '@twigpage/schema/api'
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { useCurrentUser } from '../app/current-user.ts'
import { pagePath } from '../lib/page-url.ts'
import { PHONE_QUERY } from '../shell/Layout.tsx'
import {
  DatabaseContext,
  type DatabaseEnv,
  type OpenRowOptions,
  useDb,
  ViewContext,
  type ViewEnv,
  visibleColumns,
} from './context.tsx'
import { fittingDraft, specOf, useDatabase, useDrafts, useLiveRows } from './data.ts'
import { ImportDialog } from './dialogs/ImportDialog.tsx'
import { ManageProperties } from './dialogs/ManageProperties.tsx'
import { PropertyDialog } from './properties/PropertyDialog.tsx'
import { showsError } from './query-state.ts'
import { type Peek, RowPeek } from './row/RowPeek.tsx'
import { createScreenStore, ScreenContext, usePeekMode, useScreen } from './screen.ts'
import { ViewTabs } from './tabs/ViewTabs.tsx'
import { FilterBar, Toolbar } from './toolbar/Toolbar.tsx'
import { UnsavedSign } from './UnsavedSign.tsx'
import { BoardView } from './views/BoardView.tsx'
import { CalendarView } from './views/CalendarView.tsx'
import { GalleryView, ListView } from './views/ListViews.tsx'
import { TableView } from './views/TableView.tsx'
import { TimelineView } from './views/TimelineView.tsx'

interface Props {
  databaseId: string
  spaceId: string
  canEdit: boolean
  compact: boolean
  /** The chosen view; an unknown or missing id shows the first one. */
  viewId: string | null
  onView(viewId: string): void
}

/** One database on the screen, as a page body or as an embedded block. */
export function DatabaseScreen(props: Props) {
  const { t } = useTranslation()
  const database = useDatabase(props.databaseId)
  useLiveRows(props.databaseId)
  if (database.isPending) return <ScreenSkeleton />
  if (showsError(database) || !database.data)
    return (
      <Stack align="center" py={40} gap="sm">
        <Text c="dimmed">{t('errors.generic')}</Text>
        <Button variant="light" onClick={() => void database.refetch()}>
          {t('common.retry')}
        </Button>
      </Stack>
    )
  return <LoadedScreen {...props} database={database.data} />
}

function LoadedScreen({ database, spaceId, canEdit, compact, viewId, onView }: Props & { database: Database }) {
  const me = useCurrentUser()
  const navigate = useNavigate()
  const [mode] = usePeekMode()
  const isPhone = useMediaQuery(PHONE_QUERY)
  const [store] = useState(createScreenStore)
  const [peek, setPeek] = useState<Peek | null>(null)
  const view = database.views.find((v) => v.id === viewId) ?? database.views[0]

  const openRow = useCallback(
    (rowId: string, options?: OpenRowOptions) => {
      // A phone has no room beside the table; its "centre" is a full-screen sheet.
      if (mode === 'page' && !isPhone) navigate(pagePath(rowId, null))
      else setPeek({ rowId, order: options?.order ?? [], isNew: options?.isNew ?? false })
    },
    [mode, isPhone, navigate],
  )
  const env = useMemo<DatabaseEnv>(
    () => ({ database, spaceId, canEdit, me: me.user.id, compact, openRow }),
    [database, spaceId, canEdit, me.user.id, compact, openRow],
  )

  return (
    <DatabaseContext value={env}>
      <ScreenContext value={store}>
        <div
          className="tp-db"
          data-compact={compact || undefined}
          data-testid="database"
          data-database-id={database.id}
        >
          <div className="tp-db-head">
            <ViewTabs views={database.views} active={view?.id ?? ''} onSelect={onView} />
            {view && (
              <ViewScope view={view}>
                <Toolbar />
              </ViewScope>
            )}
          </div>
          <UnsavedSign databaseId={database.id} />
          {/* The server keeps at least one view, so `view` is missing only for a moment after a deletion. */}
          {view && (
            <ViewScope view={view}>
              <FilterBar />
              <ViewBody type={view.type} />
              <Dialogs />
            </ViewScope>
          )}
          <RowPeek
            peek={peek}
            mode={mode}
            onClose={() => setPeek(null)}
            onMove={(rowId) => setPeek((p) => (p ? { ...p, rowId, isNew: false } : p))}
          />
        </div>
      </ScreenContext>
    </DatabaseContext>
  )
}

/** Provides the view with the person's own filter, sorts and search. */
function ViewScope({ view, children }: { view: View; children: ReactNode }) {
  const { database } = useDb()
  const { t } = useTranslation()
  const own = useDrafts((s) => s.drafts[view.id])
  const draft = useMemo(() => fittingDraft(own, view, database.properties), [own, view, database.properties])
  useEffect(() => {
    if (!draft || draft === own) return
    useDrafts.getState().set(view.id, draft)
    notifications.show({ id: `filter-${view.id}`, message: t('databases.filter.dropped') })
  }, [draft, own, view.id, t])
  const env = useMemo<ViewEnv>(
    () => ({ view, draft, spec: specOf(view, draft), columns: visibleColumns(database, view) }),
    [view, draft, database],
  )
  return <ViewContext value={env}>{children}</ViewContext>
}

function ViewBody({ type }: { type: View['type'] }) {
  switch (type) {
    case 'table':
      return <TableView />
    case 'board':
      return <BoardView />
    case 'list':
      return <ListView />
    case 'gallery':
      return <GalleryView />
    case 'calendar':
      return <CalendarView />
    case 'timeline':
      return <TimelineView />
  }
}

function Dialogs() {
  const screen = useScreen()
  return (
    <>
      <PropertyDialog target={screen.property} onClose={() => screen.editProperty(null)} />
      <ManageProperties opened={screen.dialog === 'properties'} onClose={() => screen.setDialog(null)} />
      <ImportDialog opened={screen.dialog === 'import'} onClose={() => screen.setDialog(null)} />
    </>
  )
}

function ScreenSkeleton() {
  return (
    <Stack gap={8} aria-busy="true" py="sm">
      <Skeleton h={26} w={260} radius="sm" />
      <Skeleton h={30} radius="sm" />
      {[0, 1, 2, 3, 4].map((i) => (
        <Skeleton key={i} h={22} radius="sm" />
      ))}
    </Stack>
  )
}
