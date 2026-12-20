/**
 * Paper is white: while the browser prints, the app and the editor use their light colours. The style sheets choose by
 * these attributes and classes, so nothing has to be rendered again and it also works for the browser's own print
 * command. Changed on the document itself, because the browser takes its copy right after `beforeprint`.
 */
const ATTRIBUTES = ['data-mantine-color-scheme', 'data-color-scheme']

export function lightColoursOnPaper(target: Window): void {
  let undo: (() => void)[] = []
  const restore = () => {
    for (const step of undo) step()
    undo = []
  }
  target.addEventListener('beforeprint', () => {
    restore()
    const { documentElement } = target.document
    for (const attribute of ATTRIBUTES)
      for (const element of [documentElement, ...documentElement.querySelectorAll(`[${attribute}="dark"]`)]) {
        if (element.getAttribute(attribute) !== 'dark') continue
        element.setAttribute(attribute, 'light')
        undo.push(() => element.setAttribute(attribute, 'dark'))
        if (!element.classList.replace('dark', 'light')) continue
        undo.push(() => element.classList.replace('light', 'dark'))
      }
  })
  target.addEventListener('afterprint', restore)
}
