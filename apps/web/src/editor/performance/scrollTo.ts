/** Frames in which a jump is corrected. Blocks near the new place get their real height in the first of them. */
const CORRECTIONS = 8

/**
 * Scrolls an element into the middle of the window. Nearby it scrolls smoothly. Far away it jumps and then corrects the
 * place: blocks the browser has not shown yet have an estimated height (see `longPage.ts`), so a smooth movement
 * would end beside the element, and on its way show thousands of blocks nobody wants to see.
 */
export function scrollToElement(element: Element): void {
  const { top, bottom } = element.getBoundingClientRect()
  if (bottom > -window.innerHeight && top < 2 * window.innerHeight) {
    element.scrollIntoView({ block: 'center', behavior: 'smooth' })
    return
  }
  let left = CORRECTIONS
  const jump = () => {
    if (element.isConnected) element.scrollIntoView({ block: 'center', behavior: 'instant' })
    if (--left > 0) window.requestAnimationFrame(jump)
  }
  jump()
}
