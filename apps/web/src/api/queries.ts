import { infiniteQueryOptions, QueryClient, queryOptions } from '@tanstack/react-query'
import { api } from './client.ts'
import { isApiError } from './errors.ts'
import { loadTopLevel } from './top-levels.ts'

/**
 * Query keys in one place. Keys are arrays that start with the area, so a whole area can be invalidated with its
 * prefix, for example `keys.pages()` for every page. Editor and databases add their own keys under `editor` and
 * `databases`.
 */
export const keys = {
  instance: () => ['instance'] as const,
  me: () => ['me'] as const,
  tokens: () => ['me', 'tokens'] as const,
  spaces: () => ['spaces'] as const,
  /** Below `spaces`, so that everything that refreshes the spaces refreshes this list as well. */
  deletedSpaces: () => ['spaces', 'deleted'] as const,
  spaceAccess: (spaceId: string) => ['spaces', spaceId, 'access'] as const,
  tree: () => ['tree'] as const,
  treeSpace: (spaceId: string) => ['tree', spaceId] as const,
  children: (spaceId: string, parentId: string | null) => ['tree', spaceId, parentId ?? 'root'] as const,
  favorites: () => ['favorites'] as const,
  recent: () => ['recent'] as const,
  pages: () => ['page'] as const,
  page: (pageId: string) => ['page', pageId] as const,
  access: (pageId: string) => ['page', pageId, 'access'] as const,
  backlinks: (pageId: string) => ['page', pageId, 'backlinks'] as const,
  /** Below `publishing`, so that a finished run refreshes it as well. */
  publishingOfPage: (pageId: string) => ['publishing', 'page', pageId] as const,
  versions: (pageId: string) => ['versions', pageId] as const,
  comments: (pageId: string) => ['comments', pageId] as const,
  bySource: (sourceId: string) => ['by-source', sourceId] as const,
  trash: () => ['trash'] as const,
  trashList: (q: string) => ['trash', q] as const,
  search: (q: string, spaceId: string | null, titlesOnly: boolean) =>
    ['search', q, spaceId ?? 'all', titlesOnly] as const,
  searchAll: () => ['search'] as const,
  notifications: () => ['notifications'] as const,
  people: (q: string) => ['people', q] as const,
  database: (databaseId: string) => ['databases', databaseId] as const,
  databases: () => ['databases'] as const,
  admin: (area: string, ...rest: string[]) => ['admin', area, ...rest] as const,
  adminAll: () => ['admin'] as const,
  webhooks: () => ['webhooks'] as const,
  publishing: () => ['publishing'] as const,
  imports: () => ['imports'] as const,
}

const TRASH_PAGE = 100
/** How often the list of deleted spaces is loaded while one of them is being deleted for good. */
const PURGE_POLL_MS = 5000

export const queries = {
  instance: () =>
    queryOptions({ queryKey: keys.instance(), queryFn: ({ signal }) => api.instance(signal), staleTime: Infinity }),
  me: () => queryOptions({ queryKey: keys.me(), queryFn: ({ signal }) => api.me(signal), staleTime: 5 * 60_000 }),
  spaces: () => queryOptions({ queryKey: keys.spaces(), queryFn: ({ signal }) => api.spaces(signal) }),
  deletedSpaces: () =>
    queryOptions({
      queryKey: keys.deletedSpaces(),
      queryFn: ({ signal }) => api.admin.deletedSpaces(signal),
      // No event tells when a space is gone for good: nobody could see it any more.
      refetchInterval: (query) => (query.state.data?.some((space) => space.purging) ? PURGE_POLL_MS : false),
    }),
  children: (spaceId: string, parentId: string | null) =>
    queryOptions({
      queryKey: keys.children(spaceId, parentId),
      queryFn: ({ signal }) => (parentId ? api.children(spaceId, parentId, signal) : loadTopLevel(spaceId)),
    }),
  favorites: () => queryOptions({ queryKey: keys.favorites(), queryFn: ({ signal }) => api.favorites(signal) }),
  recent: () => queryOptions({ queryKey: keys.recent(), queryFn: ({ signal }) => api.recent(signal) }),
  page: (pageId: string) =>
    queryOptions({ queryKey: keys.page(pageId), queryFn: ({ signal }) => api.page(pageId, signal) }),
  access: (pageId: string) => queryOptions({ queryKey: keys.access(pageId), queryFn: () => api.access(pageId) }),
  backlinks: (pageId: string) =>
    queryOptions({ queryKey: keys.backlinks(pageId), queryFn: ({ signal }) => api.backlinks(pageId, signal) }),
  trash: (q: string) =>
    infiniteQueryOptions({
      queryKey: keys.trashList(q),
      queryFn: ({ pageParam, signal }) => api.trash({ q, cursor: pageParam, limit: TRASH_PAGE }, signal),
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (page) => (page.length < TRASH_PAGE ? undefined : page.at(-1)?.cursor),
    }),
  notifications: () => queryOptions({ queryKey: keys.notifications(), queryFn: () => api.notifications() }),
}

/** Errors that will not go away by asking again. */
const permanent = (error: unknown) =>
  isApiError(error) &&
  ['not_found', 'forbidden', 'unauthenticated', 'bad_request', 'invalid_response'].includes(error.code)

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // Live events invalidate what changed, so data can be kept for a while without refetching on every focus.
        staleTime: 30_000,
        gcTime: 10 * 60_000,
        refetchOnWindowFocus: false,
        retry: (count, error) => !permanent(error) && count < 2,
      },
      mutations: { retry: false },
    },
  })
}
