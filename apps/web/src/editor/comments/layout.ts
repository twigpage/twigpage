/** Positions of thread cards beside the text: each as close to its passage as possible, without overlapping. */

export interface CardSlot {
  id: string
  /** Where the passage is, in pixels from the top of the layer. */
  anchor: number
  height: number
}

/**
 * The active card sits exactly at its passage; the others move down (below it) or up (above it) as little as
 * needed. Cards never go above the layer: then everything is laid out downwards from the top.
 */
export function layoutCards(slots: readonly CardSlot[], activeId: string | null, gap = 8): Map<string, number> {
  const sorted = [...slots].sort((a, b) => a.anchor - b.anchor || a.id.localeCompare(b.id))
  const tops = new Map<string, number>()
  const activeIndex = activeId ? sorted.findIndex((slot) => slot.id === activeId) : -1
  if (activeIndex < 0) return downwards(sorted, 0, gap)
  const active = sorted[activeIndex]!
  tops.set(active.id, Math.max(0, active.anchor))
  let bottom = Math.max(0, active.anchor) + active.height
  for (const slot of sorted.slice(activeIndex + 1)) {
    const top = Math.max(slot.anchor, bottom + gap)
    tops.set(slot.id, top)
    bottom = top + slot.height
  }
  let limit = Math.max(0, active.anchor)
  for (const slot of sorted.slice(0, activeIndex).reverse()) {
    const top = Math.min(slot.anchor, limit - gap - slot.height)
    if (top < 0) return downwards(sorted, 0, gap)
    tops.set(slot.id, top)
    limit = top
  }
  return tops
}

function downwards(sorted: readonly CardSlot[], start: number, gap: number): Map<string, number> {
  const tops = new Map<string, number>()
  let bottom = start - gap
  for (const slot of sorted) {
    const top = Math.max(slot.anchor, bottom + gap, 0)
    tops.set(slot.id, top)
    bottom = top + slot.height
  }
  return tops
}

/** Room needed beside the text for the margin cards; below that the threads open in a popover. */
export const MARGIN_CARD_WIDTH = 280
export const MARGIN_GAP = 24

export function fitsMargin(editorRight: number, viewportWidth: number): boolean {
  return viewportWidth - editorRight >= MARGIN_CARD_WIDTH + MARGIN_GAP + 8
}
