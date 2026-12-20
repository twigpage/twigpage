import { onUnsentChange, unsentOn } from '../../lib/unsent.ts'
import { type ConnectOptions, connectPage, type PageConnection } from './connection.ts'
import { fateOfText } from './status.ts'

/**
 * Connections whose page is not open any more but which still have something to send, or text that the server refuses
 * or has no place for. They go on until everything is on the server, or the person has copied the text or given it up. Who opens the page
 * again before that goes on with the same document.
 */
const left = new Set<PageConnection>()

/**
 * Uploads end with a change of the document, which has to reach the server as well. Words without a place on the page
 * wait in the connection until the person has seen them.
 */
const isBusy = (connection: PageConnection): boolean =>
  fateOfText(connection.getState()) !== null ||
  unsentOn(connection.pageId).some((one) => one.kind === 'upload' || one.fate === 'displaced')

export function openConnection(pageId: string, options?: ConnectOptions): PageConnection {
  const kept = [...left].find((connection) => connection.pageId === pageId)
  if (!kept) return connectPage(pageId, options)
  left.delete(kept)
  kept.setPresent(true)
  // The page may be out of the trash or shared again since then.
  kept.resume()
  return kept
}

export function leaveConnection(connection: PageConnection): void {
  if (isBusy(connection)) {
    connection.setPresent(false)
    left.add(connection)
  } else connection.destroy()
}

/** Whether a page goes on sending without being open. */
export const isLeft = (pageId: string): boolean => [...left].some((connection) => connection.pageId === pageId)

onUnsentChange(() => {
  for (const connection of left) {
    if (isBusy(connection)) continue
    left.delete(connection)
    connection.destroy()
  }
})
