import type { Me } from '@twigpage/schema/api'
import { createContext, useContext } from 'react'

export const CurrentUserContext = createContext<Me | null>(null)

/** The signed-in person. Only valid below `AuthGate`. */
export function useCurrentUser(): Me {
  const me = useContext(CurrentUserContext)
  if (!me) throw new Error('useCurrentUser used outside AuthGate')
  return me
}
