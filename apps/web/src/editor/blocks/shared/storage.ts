/**
 * Small per-browser preferences of the person (open toggles, wrapped code). They change only how a block is shown
 * here, never the document, so they do not belong into the shared Yjs document.
 */
const PREFIX = 'twigpage.block.'

export function readFlag(kind: string, blockId: string, fallback = false): boolean {
  try {
    const value = window.localStorage.getItem(`${PREFIX}${kind}.${blockId}`)
    return value === null ? fallback : value === '1'
  } catch {
    // Storage can be disabled; the default is fine then.
    return fallback
  }
}

export function writeFlag(kind: string, blockId: string, value: boolean, fallback = false): void {
  try {
    const key = `${PREFIX}${kind}.${blockId}`
    if (value === fallback) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value ? '1' : '0')
  } catch {
    // See above: without storage the choice lasts until the page is reloaded.
  }
}
