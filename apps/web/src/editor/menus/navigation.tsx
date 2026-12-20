import { useEffect } from 'react'
import { useInRouterContext, useNavigate } from 'react-router'
import { pageIdOfPath, pagePath } from '../../lib/page-url.ts'

/**
 * Editor callbacks (link clicks, mention clicks) run outside React's render, so they cannot use router hooks. The
 * router bridge, rendered inside the editor, registers the router's navigate function here. Without a router (the
 * unit tests) navigation falls back to a normal page load.
 */
let navigateImpl: ((path: string) => void) | null = null

export function navigateTo(path: string): void {
  if (navigateImpl) navigateImpl(path)
  else window.location.assign(path)
}

/** `title` makes the address readable where it is known; the page opens without it as well. */
export const navigateToPage = (pageId: string, blockId?: string | null, title?: string | null): void => {
  const path = pagePath(pageId, title, blockId)
  // A link to a block of the open page only changes the hash; the editor scrolls to it.
  if (pageIdOfPath(window.location.pathname) === pageId && blockId) {
    window.location.hash = encodeURIComponent(blockId)
    return
  }
  navigateTo(path)
}

function RouterBridge() {
  const navigate = useNavigate()
  useEffect(() => {
    navigateImpl = (path) => void navigate(path)
    return () => {
      navigateImpl = null
    }
  }, [navigate])
  return null
}

export function NavigationBridge() {
  return useInRouterContext() ? <RouterBridge /> : null
}
