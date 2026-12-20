import { type QueryClient, useQuery } from '@tanstack/react-query'
import type { RecentPage } from '@twigpage/schema/api'
import { api } from '../api/client.ts'
import { keys, queries } from '../api/queries.ts'

/** Pages the person visited last, newest first. The server keeps them, so they follow the person across devices. */
export function useRecentPages(): { pages: RecentPage[]; isPending: boolean } {
  const recent = useQuery(queries.recent())
  return { pages: recent.data ?? [], isPending: recent.isPending }
}

/** Records a visit; the list is refreshed afterwards. Failing to record a visit must not disturb reading. */
export function recordVisit(client: QueryClient, pageId: string): void {
  api.visit(pageId).then(
    () => client.invalidateQueries({ queryKey: keys.recent() }),
    (error: unknown) => console.warn('Visit not recorded', error),
  )
}

export function updateRecent(client: QueryClient, change: (list: RecentPage[]) => RecentPage[]): void {
  client.setQueryData<RecentPage[]>(keys.recent(), (list) => (list ? change(list) : list))
}
