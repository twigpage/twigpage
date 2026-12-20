import { Alert, Skeleton, Stack, Text } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { type Page, roleAtLeast } from '@twigpage/schema/api'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router'
import { queries } from '../api/queries.ts'
import { PageIcon } from '../lib/PageIcon.tsx'
import { DatabaseScreen } from './DatabaseScreen.tsx'
import './databases.css'
import { pagePath } from '../lib/page-url.ts'
import { accessGone, showsError } from './query-state.ts'

/** The body of a database page: view tabs, toolbar and the chosen view. The view is part of the address (`?view=`). */
export function DatabasePage({ page }: { page: Page }) {
  const [params, setParams] = useSearchParams()
  return (
    <DatabaseScreen
      databaseId={page.id}
      spaceId={page.spaceId}
      canEdit={roleAtLeast(page.role, 'edit') && !page.deletedAt}
      compact={false}
      viewId={params.get('view')}
      onView={(viewId) =>
        setParams(
          (current) => {
            const next = new URLSearchParams(current)
            next.set('view', viewId)
            return next
          },
          { replace: true },
        )
      }
    />
  )
}

/**
 * A database view embedded in a page body. Compact: the title links to the database, the tabs switch views for this
 * person only (the block keeps the view it was placed with). Readers of the database see it without edit controls.
 */
export function DatabaseViewBlock({ databaseId, viewId }: { databaseId: string; viewId: string | null }) {
  const { t } = useTranslation()
  const page = useQuery(queries.page(databaseId))
  const [current, setCurrent] = useState<string | null>(viewId)
  if (page.isPending)
    return (
      <Stack gap={6} className="tp-db-block" aria-busy="true">
        <Skeleton h={18} w={180} radius="sm" />
        <Skeleton h={120} radius="sm" />
      </Stack>
    )
  if (showsError(page) || !page.data)
    return (
      <Alert variant="light" color="gray" className="tp-db-block" data-testid="database-view-unavailable">
        {accessGone(page) ? t('databases.block.noAccess') : t('errors.generic')}
      </Alert>
    )
  const db = page.data
  return (
    <div className="tp-db-block" data-testid="database-block">
      <Link to={`${pagePath(db.id, db.title)}${current ? `?view=${current}` : ''}`} className="tp-db-block-title">
        <PageIcon icon={db.icon} kind="database" size={18} />
        <Text component="span" fw={650} fz="lg">
          {db.title || t('databases.untitled')}
        </Text>
      </Link>
      <DatabaseScreen
        databaseId={db.id}
        spaceId={db.spaceId}
        canEdit={roleAtLeast(db.role, 'edit') && !db.deletedAt}
        compact
        viewId={current}
        onView={setCurrent}
      />
    </div>
  )
}
