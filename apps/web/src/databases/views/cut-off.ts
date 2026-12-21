/** True when something in the element runs out of its box: a text that ends in "…", a row of chips cut at the edge. */
export function isCutOff(element: HTMLElement): boolean {
  if (element.scrollWidth > element.clientWidth) return true
  for (const child of element.querySelectorAll<HTMLElement>('*')) if (child.scrollWidth > child.clientWidth) return true
  return false
}

/**
 * Shows the whole value as the tooltip of a cell while the pointer is over it, but only when the cell cannot show all
 * of it: a tooltip that repeats what is readable anyway is noise. Measured when the pointer arrives, so that nothing is
 * measured for the cells nobody looks at.
 */
export function showWholeWhenCutOff(cell: HTMLElement, text: () => string): void {
  const whole = isCutOff(cell) ? text() : ''
  if (whole) cell.title = whole
  else cell.removeAttribute('title')
}
