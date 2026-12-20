import { type RefObject, useEffect } from 'react'

/**
 * For rows that scroll sideways when there is little room (tabs, the sections on a phone): brings the open item into
 * view when another one is opened. An item that can be seen completely stays where it is.
 */
export function useOpenInView(row: RefObject<HTMLElement | null>, selector: string, open: unknown): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: `open` says when another item was opened.
  useEffect(() => {
    const item = row.current?.querySelector(selector)
    if (!row.current || !item) return
    const frame = row.current.getBoundingClientRect()
    const place = item.getBoundingClientRect()
    if (place.left >= frame.left && place.right <= frame.right) return
    row.current.scrollLeft += place.left + place.width / 2 - (frame.left + frame.width / 2)
  }, [row, selector, open])
}
