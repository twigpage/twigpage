import type { Query, QueryClient, QueryFilters } from '@tanstack/react-query'
import { ClientEvent } from '@twigpage/schema/api'
import { create } from 'zustand'
import { API_BASE, api } from './client.ts'
import { hasCode } from './errors.ts'
import { afterOwnChanges } from './own-changes.ts'
import { keys } from './queries.ts'
import { session } from './session.ts'

export type ConnectionState = 'connecting' | 'open' | 'reconnecting'

/** State for the offline banner. `online` follows the browser, `events` the event stream. */
export const useConnection = create<{ online: boolean; events: ConnectionState }>(() => ({
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
  events: 'connecting',
}))

type Listener = (event: ClientEvent) => void
const listeners = new Set<Listener>()

/** Lets other parts (editor, databases) react to events beyond query invalidation. */
export function onLiveEvent(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Which queries an event makes outdated. Exported for tests. */
export function invalidationsFor(event: ClientEvent): (readonly unknown[])[] {
  switch (event.type) {
    case 'page.created':
      return [keys.children(event.spaceId, event.parentId), keys.page(event.pageId)]
    case 'page.updated':
      // Titles appear in breadcrumbs, favourites, backlinks and search, so every page query may be affected.
      return [
        keys.children(event.spaceId, event.parentId),
        keys.pages(),
        keys.favorites(),
        keys.recent(),
        keys.searchAll(),
      ]
    case 'page.moved':
      return [
        keys.children(event.oldSpaceId, event.oldParentId),
        keys.children(event.spaceId, event.parentId),
        keys.pages(),
        keys.favorites(),
      ]
    case 'page.deleted':
    case 'page.restored':
      return [
        keys.children(event.spaceId, event.parentId),
        keys.pages(),
        keys.trash(),
        keys.favorites(),
        keys.recent(),
        keys.searchAll(),
      ]
    case 'properties.changed':
      return [keys.page(event.pageId), keys.database(event.databaseId)]
    case 'database.changed':
      return [keys.database(event.databaseId)]
    case 'comments.changed':
      return [keys.comments(event.pageId), keys.page(event.pageId)]
    case 'versions.changed':
      return [keys.versions(event.pageId)]
    case 'space.changed':
      return [keys.spaces(), keys.treeSpace(event.spaceId)]
    case 'access.changed':
      return [
        keys.spaces(),
        keys.tree(),
        keys.pages(),
        keys.favorites(),
        keys.recent(),
        keys.searchAll(),
        keys.databases(),
        // Both lists leave out what the person cannot see, such as the pages of a deleted space.
        keys.trash(),
        keys.notifications(),
      ]
    case 'notifications.changed':
      return [keys.notifications()]
    case 'publishing.changed':
      return [keys.publishing()]
    case 'events.missed':
      return [[]]
  }
}

/**
 * Marks queries as outdated, which loads those on the screen again. The library does not repeat a first request that is
 * still under way, although its answer may be older than the change: those are marked again once the answer is there.
 * A request that fails stays as it is. Otherwise its message would vanish with every event.
 */
export function outdate(client: QueryClient, filters: QueryFilters = {}): void {
  const cache = client.getQueryCache()
  const underWay = (query: Query) => query.state.fetchStatus !== 'idle'
  const first = new Set(cache.findAll(filters).filter((query) => query.state.data === undefined && underWay(query)))
  void client.invalidateQueries(filters)
  if (first.size === 0) return
  const stop = cache.subscribe(() => {
    const arrived = [...first].filter((query) => !underWay(query))
    for (const query of arrived) first.delete(query)
    if (first.size === 0) stop()
    const answered = arrived.filter((query) => query.state.status === 'success')
    if (answered.length > 0) void client.invalidateQueries({ predicate: (query) => answered.includes(query) })
  })
}

/** Events come in groups: a bulk change or an import sends thousands within a moment. */
const GROUP_MS = 30

/**
 * Marks the queries of events as outdated, each once per group of events. Doing it for every event would start the same
 * request again and again, each time giving up the one before.
 */
export function invalidator(client: QueryClient): (event: ClientEvent) => void {
  const waiting = new Map<string, readonly unknown[]>()
  return (event) => {
    if (waiting.size === 0)
      setTimeout(() => {
        const outdated = [...waiting.values()]
        waiting.clear()
        for (const queryKey of outdated) {
          const load = () => outdate(client, { queryKey })
          if (queryKey[0] === keys.tree()[0]) afterOwnChanges(load)
          else load()
        }
      }, GROUP_MS)
    for (const key of invalidationsFor(event)) waiting.set(JSON.stringify(key), key)
  }
}

/**
 * Asks whether somebody is still signed in. For refusals that do not say why: without this, a page that only waits for
 * news would go on trying to connect for ever.
 */
export async function checkSession(): Promise<void> {
  try {
    await api.me()
  } catch (error) {
    if (hasCode(error, 'unauthenticated')) session.expired()
  }
}

const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000]

/**
 * Keeps one EventSource open while signed in. The first one begins with what happened since the page was opened, because
 * the first data was asked for before the stream was there. When it opens again after a break, everything is loaded
 * again.
 */
export function startLiveEvents(client: QueryClient): () => void {
  let source: EventSource | null = null
  let attempt = 0
  let opened = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  const invalidate = invalidator(client)

  const connect = () => {
    if (stopped) return
    // The time since the page was opened. The way of this request to the server needs no extra: the page itself took
    // longer to get here, and everything else was asked for after that.
    const since = Math.round(performance.now())
    source = new EventSource(`${API_BASE}/events?since=${since}`, { withCredentials: true })
    source.onopen = () => {
      attempt = 0
      if (opened) outdate(client)
      opened = true
      useConnection.setState({ events: 'open' })
    }
    source.onmessage = (message) => {
      let data: unknown
      try {
        data = JSON.parse(message.data as string)
      } catch {
        console.warn('Ignored a live event that is not JSON')
        return
      }
      const parsed = ClientEvent.safeParse(data)
      if (!parsed.success) {
        // Newer servers may send event types this client does not know yet.
        console.warn('Ignored an unknown live event', data)
        return
      }
      invalidate(parsed.data)
      for (const listener of listeners) listener(parsed.data)
    }
    source.onerror = () => {
      // The browser retries by itself while the state is CONNECTING; a CLOSED source needs a new one.
      useConnection.setState({ events: 'reconnecting' })
      if (source?.readyState === EventSource.CLOSED) {
        source.close()
        void checkSession()
        const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!
        attempt += 1
        timer = setTimeout(connect, delay)
      }
    }
  }

  const onOnline = () => {
    useConnection.setState({ online: true })
    if (source?.readyState === EventSource.CLOSED) {
      if (timer) clearTimeout(timer)
      connect()
    }
  }
  const onOffline = () => useConnection.setState({ online: false })
  window.addEventListener('online', onOnline)
  window.addEventListener('offline', onOffline)
  connect()

  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
    source?.close()
    window.removeEventListener('online', onOnline)
    window.removeEventListener('offline', onOffline)
  }
}
