import { useEffect, useState } from 'react'
import type { PageConnection } from './connection.ts'

/** Colours for cursors and avatars. Readable with white text (4.5 : 1), distinct from each other in light and dark mode. */
export const PERSON_COLORS = [
  '#c2410c',
  '#2a7f3a',
  '#1971c2',
  '#9c36b5',
  '#c2255c',
  '#0b7285',
  '#946200',
  '#5f3dc4',
  '#087f5b',
  '#a61e4d',
] as const

/** The same person gets the same colour in every browser and on every page. */
export function colorOf(userId: string): string {
  let hash = 0
  for (let i = 0; i < userId.length; i++) hash = (hash * 31 + userId.charCodeAt(i)) | 0
  return PERSON_COLORS[Math.abs(hash) % PERSON_COLORS.length]!
}

export interface PresentPerson {
  id: string
  name: string
  color: string
  avatarUrl: string | null
  /** Open in more than one tab or browser. */
  sessions: number
}

interface AwarenessUser {
  id?: unknown
  name?: unknown
  color?: unknown
  avatarUrl?: unknown
}

/** Reduces the awareness states of all connections to one entry per person, without the own connections. */
export function presentPeople(
  states: Iterable<[number, Record<string, unknown>]>,
  ownClientId: number,
  ownUserId: string,
): PresentPerson[] {
  const people = new Map<string, PresentPerson>()
  for (const [clientId, state] of states) {
    if (clientId === ownClientId) continue
    const user = state['user'] as AwarenessUser | undefined
    if (!user || typeof user.id !== 'string' || typeof user.name !== 'string' || user.id === ownUserId) continue
    const known = people.get(user.id)
    if (known) known.sessions++
    else
      people.set(user.id, {
        id: user.id,
        name: user.name,
        color: typeof user.color === 'string' ? user.color : colorOf(user.id),
        avatarUrl: typeof user.avatarUrl === 'string' ? user.avatarUrl : null,
        sessions: 1,
      })
  }
  return [...people.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export function usePresence(connection: PageConnection, ownUserId: string): PresentPerson[] {
  const [people, setPeople] = useState<PresentPerson[]>([])
  useEffect(() => {
    const awareness = connection.provider.awareness
    if (!awareness) return
    let shown = '[]'
    // Runs for every movement of every cursor, so React hears of it only when the list of people changes.
    const update = () => {
      const next = presentPeople(
        awareness.getStates() as Map<number, Record<string, unknown>>,
        awareness.clientID,
        ownUserId,
      )
      const key = JSON.stringify(next)
      if (key === shown) return
      shown = key
      setPeople(next)
    }
    setPeople([])
    update()
    awareness.on('change', update)
    return () => awareness.off('change', update)
  }, [connection, ownUserId])
  return people
}
