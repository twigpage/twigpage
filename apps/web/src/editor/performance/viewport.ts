/**
 * BlockNote's view writes the size of the window into custom properties of `<html>` when it mounts. They are inherited,
 * so the browser then computes the style of every element again, right after it did so for the new page: more than a
 * second on a page with 3,000 blocks. Writing the same values before the blocks exist leaves nothing to change.
 * BlockNote keeps them up to date and removes them with its last view.
 */
export function prepareViewport(): void {
  const { style } = document.documentElement
  const viewport = window.visualViewport
  style.setProperty('--bn-vv-top', `${viewport?.offsetTop ?? 0}px`)
  style.setProperty('--bn-vv-left', `${viewport?.offsetLeft ?? 0}px`)
  style.setProperty('--bn-vv-width', `${viewport?.width ?? window.innerWidth}px`)
  style.setProperty('--bn-vv-height', `${viewport?.height ?? window.innerHeight}px`)
  style.setProperty('--bn-vv-scale', `${viewport?.scale ?? 1}`)
}
