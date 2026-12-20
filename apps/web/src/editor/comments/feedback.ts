import { notifications } from '@mantine/notifications'
import type { TFunction } from 'i18next'
import { errorKey, hasCode } from '../../api/errors.ts'

/**
 * Runs a comment action and tells the person when it fails. The error is passed on, so a composer can keep the text.
 */
export async function withFeedback<T>(t: TFunction, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const key = hasCode(error, 'network') ? 'editor.comments.failed' : errorKey(error)
    notifications.show({ color: 'red', message: t(key) })
    throw error
  }
}

/** For buttons without a text field: the failure is shown and needs no further handling. */
export function fireAndShow(t: TFunction, run: () => Promise<unknown>): void {
  withFeedback(t, run).catch(() => {
    // Already shown to the person by `withFeedback`; the optimistic change has been rolled back.
  })
}
