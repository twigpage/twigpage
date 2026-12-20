import type { ReactNode } from 'react'
import { useInRouterContext, useNavigate } from 'react-router'
import { pagePath } from '../../../lib/page-url.ts'

/** A link to a page of the app that stays inside the app (no reload) where a router is present. */
export function PageLink(props: {
  pageId: string
  /** For a readable address; the page opens without it as well. */
  title?: string | null
  className?: string
  children: ReactNode
  testId?: string
}) {
  return useInRouterContext() ? <RouterLink {...props} /> : <PlainLink {...props} />
}

function RouterLink({ pageId, title, className, children, testId }: Parameters<typeof PageLink>[0]) {
  const navigate = useNavigate()
  const href = pagePath(pageId, title)
  return (
    <a
      href={href}
      className={className}
      data-testid={testId}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        void navigate(href)
      }}
    >
      {children}
    </a>
  )
}

function PlainLink({ pageId, title, className, children, testId }: Parameters<typeof PageLink>[0]) {
  return (
    <a href={pagePath(pageId, title)} className={className} data-testid={testId}>
      {children}
    </a>
  )
}
