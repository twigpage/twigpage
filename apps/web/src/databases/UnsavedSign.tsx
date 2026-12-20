import { useQueryClient } from '@tanstack/react-query'
import type { Page } from '@twigpage/schema/api'
import { CloudOff } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { keys } from '../api/queries.ts'
import { knownTitle, useShowsPage } from '../lib/unsent.ts'
import { useLateRows } from './row-changes.ts'

/** Says beside the values of a database that some of them are not saved yet. */
export function UnsavedSign({ databaseId }: { databaseId: string }) {
  const { t } = useTranslation()
  const late = useLateRows(databaseId)
  const page = useQueryClient().getQueryData<Page>(keys.page(databaseId))
  useShowsPage(databaseId, page?.title ?? knownTitle(databaseId))
  if (!late) return null
  return (
    <div className="tp-db-unsaved" role="status" data-testid="rows-unsaved">
      <CloudOff size={14} aria-hidden />
      {t('databases.unsaved')}
    </div>
  )
}
