import { placeOf } from './page-url.ts'

/** Counts what is typed anywhere, to notice that somebody has gone on writing. */
let typed = 0
document.addEventListener(
  'beforeinput',
  () => {
    typed += 1
  },
  { capture: true },
)

const focusOf = (element: Element | null) => ({
  field:
    element instanceof HTMLElement && (element.isContentEditable || element.matches('input, textarea, select'))
      ? element
      : null,
  dialog: element?.closest('[role="dialog"]') ?? null,
})

/**
 * Remembers where somebody is when they start something that takes a while. The function it returns says whether they
 * are still there: on the same page, not in another field or dialog, and not typing. Only then may the answer open a
 * page, move the cursor or close something; otherwise it would take them away from what they are doing by now.
 */
export function stillHere(): () => boolean {
  const start = { place: placeOf(location.pathname), typed, ...focusOf(document.activeElement) }
  return () => {
    if (placeOf(location.pathname) !== start.place || typed !== start.typed) return false
    const now = focusOf(document.activeElement)
    return (!now.field || now.field === start.field) && (!now.dialog || now.dialog === start.dialog)
  }
}
