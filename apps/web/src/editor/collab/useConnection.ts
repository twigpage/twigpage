import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ConnectOptions, PageConnection } from './connection.ts'
import { leaveConnection, openConnection } from './pool.ts'
import { type ConnectionState, initialConnectionState } from './status.ts'

/**
 * Opens the live connection of a page and leaves it when the page changes or the editor unmounts. `text` must always be
 * the same function.
 */
export function usePageConnection(pageId: string, text?: ConnectOptions['text']): PageConnection | null {
  const [connection, setConnection] = useState<PageConnection | null>(null)
  useEffect(() => {
    const opened = openConnection(pageId, text ? { text } : {})
    setConnection(opened)
    return () => {
      setConnection(null)
      leaveConnection(opened)
    }
  }, [pageId, text])
  return connection?.pageId === pageId ? connection : null
}

const noop = () => () => {}
const initial = () => initialConnectionState

/**
 * One fact about the connection. While somebody types, the state changes between saving and saved, so components
 * subscribe to the part they show. `select` must return a plain value, not a new object.
 */
export function useConnectionValue<T extends string | number | boolean>(
  connection: PageConnection | null,
  select: (state: ConnectionState) => T,
): T {
  const getState = connection?.getState ?? initial
  return useSyncExternalStore(connection?.subscribe ?? noop, () => select(getState()))
}
