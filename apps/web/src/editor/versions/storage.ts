import type { VersionStorage } from '@blocknote/core/extensions'
import type * as Y from 'yjs'
import { attempt, toSnapshot, toSnapshotPage, versionsApi } from './api.ts'

/** How long a restore waits for the live document to receive the server's change before it counts as done anyway. */
const RESTORE_ECHO_MS = 4000

/**
 * Versions are stored by the server. A restore is a server operation too: the server writes the old content into the
 * live document as a new change, so people who are typing at the same time keep their connection and their cursor.
 */
export function createVersionStorage(pageId: string, liveDoc: () => Y.Doc | null): VersionStorage<Uint8Array> {
  return {
    showCurrentVersion: true,
    historyIncludesBeginning: true,
    list: (signal, cursor) => attempt(async () => toSnapshotPage(await versionsApi.list(pageId, cursor, signal))),
    getContent: (id, signal) => attempt(() => versionsApi.ydoc(id, signal)),
    // The server names its own current state, which includes everything this browser has sent.
    create: (_content, name) => attempt(async () => toSnapshot(await versionsApi.create(pageId, name ?? ''))),
    rename: (id, name) => attempt(async () => void (await versionsApi.rename(id, name ?? null))),
    restore: (id) =>
      attempt(async () => {
        const echo = waitForRemoteChange(liveDoc())
        try {
          await versionsApi.restore(id)
          await echo.done
        } finally {
          echo.cancel()
        }
      }),
  }
}

/**
 * Resolves once the live document receives a change, or after a timeout (a restore to identical content sends none).
 * While the preview is open the editor works on a copy, so every change of the live document comes from the server.
 */
export function waitForRemoteChange(
  doc: Y.Doc | null,
  timeoutMs = RESTORE_ECHO_MS,
): { done: Promise<void>; cancel: () => void } {
  if (!doc) return { done: Promise.resolve(), cancel: () => {} }
  let seen = false
  let wake: (() => void) | null = null
  const onUpdate = () => {
    seen = true
    wake?.()
  }
  doc.on('update', onUpdate)
  const cancel = () => doc.off('update', onUpdate)
  return {
    cancel,
    // Only awaited after the request returned: the change may arrive before or after the answer.
    get done() {
      if (seen) return Promise.resolve()
      return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    },
  }
}
