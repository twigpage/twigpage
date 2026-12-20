import { type RefObject, useEffect, useRef } from 'react'

/** False once the component is gone. For answers that come late. */
export function useOpen(): RefObject<boolean> {
  const open = useRef(true)
  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])
  return open
}

/**
 * The same function, but it does nothing once the component is gone. A form closes its dialog with it: the answer to
 * something saved earlier must not close the dialog that was opened after it.
 */
export function useWhileOpen<A extends unknown[]>(run: (...args: A) => void): (...args: A) => void {
  const open = useOpen()
  return (...args) => {
    if (open.current) run(...args)
  }
}

/**
 * Runs when the component really goes, with the newest props and state. In development React takes every new component
 * away once and puts it back; that does not count.
 */
export function useGone(run: () => void): void {
  const newest = useRef(run)
  useEffect(() => {
    newest.current = run
  })
  const open = useOpen()
  useEffect(() => () => queueMicrotask(() => !open.current && newest.current()), [open])
}
