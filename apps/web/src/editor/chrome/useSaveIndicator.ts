import { useEffect, useState } from 'react'
import type { PageConnection } from '../collab/connection.ts'
import { type SaveIndicator, saveIndicator } from '../collab/status.ts'

const QUIET_MS = 400

/**
 * The save state to show. The server reports a save every few seconds while somebody types, and the next key makes the
 * state "saving" again; "saved" is therefore shown only after a short quiet time, so it does not flicker between two
 * keys. It never says "saved" too early.
 */
export function useSaveIndicator(connection: PageConnection): SaveIndicator {
  const [shown, setShown] = useState(() => saveIndicator(connection.getState()))
  useEffect(() => {
    let current = saveIndicator(connection.getState())
    let timer: ReturnType<typeof setTimeout> | undefined
    setShown(current)
    const show = (next: SaveIndicator) => {
      if (next === current) return
      current = next
      setShown(next)
    }
    const unsubscribe = connection.subscribe(() => {
      const next = saveIndicator(connection.getState())
      clearTimeout(timer)
      if (current === 'saving' && next === 'saved') timer = setTimeout(() => show('saved'), QUIET_MS)
      else show(next)
    })
    return () => {
      clearTimeout(timer)
      unsubscribe()
    }
  }, [connection])
  return shown
}
