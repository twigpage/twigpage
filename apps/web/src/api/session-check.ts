import type { QueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { api } from './client.ts'
import { hasCode } from './errors.ts'
import { outdate } from './live-events.ts'
import { keys } from './queries.ts'
import { session } from './session.ts'

/** Whether the session has ended while the app stays open, because something in it is not sent yet. */
export const useSessionEnded = (): boolean => useSyncExternalStore(session.onEndedChange, () => session.ended)

/**
 * Asks whether the same person is signed in again, for example in another tab, and goes on if so. Somebody else who
 * signs in in this browser must not send what this person has typed.
 */
export async function continueSession(client: QueryClient): Promise<void> {
  try {
    const me = await api.me()
    if (!session.ended || me.user.id !== session.person) return
    client.setQueryData(keys.me(), me)
    session.renewed(me.csrfToken)
    outdate(client)
  } catch (error) {
    // Still signed out, or the server cannot be reached: the next look will tell.
    if (!hasCode(error, 'unauthenticated')) console.warn('Session not checked', error)
  }
}
