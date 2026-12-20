import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { stillHere } from '../lib/attention.ts'
import { notifyCreated } from '../lib/notify-action.tsx'
import { once } from '../lib/once.ts'
import { pagePath } from '../lib/page-url.ts'
import { type OpenRowOptions, useDb } from './context.tsx'

/**
 * Creates a row and opens it. Who has gone on to something else before the server has answered is told about the row
 * instead. `what` names the new row (its day, group or template): a double click creates one, while a click on another
 * day creates another.
 */
export function useOpenNew() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { database, openRow } = useDb()
  return (what: string, create: () => Promise<{ id: string } | null>, options?: () => OpenRowOptions) =>
    once(`row in ${database.id}: ${what}`, async () => {
      const here = stillHere()
      const page = await create()
      if (!page) return
      if (here()) openRow(page.id, { isNew: true, ...options?.() })
      else notifyCreated(t('databases.rowCreated'), () => navigate(pagePath(page.id, null)))
    })
}
