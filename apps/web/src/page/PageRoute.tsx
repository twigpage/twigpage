import { Center, Loader, Stack, Text } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { idInPageSegment } from '@twigpage/schema/api'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation, useNavigate, useParams } from 'react-router'
import { api } from '../api/client.ts'
import { hasCode } from '../api/errors.ts'
import { keys, queries } from '../api/queries.ts'
import { isMissing, LoadErrorPage, NotFoundPage } from '../app/StatusPages.tsx'
import { pagePath } from '../lib/page-url.ts'
import { currentPageId } from '../shell/useCurrentPageId.ts'
import { PageView } from './PageView.tsx'

/**
 * `/p/:segment`: the id of a page, usually with its title in front (`<title>-<id>`). Only the id decides which page
 * opens. 32 characters without dashes are an older or imported address and are resolved first.
 */
export function PageRoute() {
  const { segment = '' } = useParams()
  const found = idInPageSegment(segment)
  if (!found) return <NotFoundPage />
  if (!found.certain) return <Resolver segment={segment} />
  return (
    <>
      <TitleInAddress pageId={found.id} />
      <PageView key={found.id} pageId={found.id} />
    </>
  )
}

/** `/:segment`: only addresses that end in an id are pages; everything else is unknown. */
export function SlugRoute() {
  const { segment = '' } = useParams()
  if (!idInPageSegment(segment)) return <NotFoundPage />
  return <Resolver segment={segment} />
}

/** How long the title must stay the same before the address follows it, so typing a title does not flood the history. */
const FOLLOW_AFTER_MS = 400

/**
 * Keeps the title in the address of the open page right: after a link with an old title or with none, and when the
 * title changes while the page is open. The entry in the browser's history is replaced, so Back still leads to where
 * the person came from.
 */
function TitleInAddress({ pageId }: { pageId: string }) {
  const title = useQuery({ ...queries.page(pageId), enabled: false }).data?.title
  const location = useLocation()
  const navigate = useNavigate()
  const wanted = title === undefined ? null : pagePath(pageId, title)
  // The first correction after opening a page is immediate; later ones wait for a pause in typing.
  const first = useRef(true)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page starts over
  useEffect(() => {
    first.current = true
  }, [pageId])
  useEffect(() => {
    if (!wanted || wanted === location.pathname) {
      if (wanted) first.current = false
      return
    }
    const follow = () => {
      // The router may have gone on to another page while the screen has not shown it yet (a click right before the
      // pause ended). Then this page is not the open one any more, and its address must not replace the new one.
      if (currentPageId() !== pageId) return
      first.current = false
      // For the same reason, what follows the path is read from the address itself: a view chosen a moment ago stays.
      void navigate(
        { pathname: wanted, search: window.location.search, hash: window.location.hash },
        { replace: true, state: location.state },
      )
    }
    if (first.current) {
      follow()
      return
    }
    const timer = window.setTimeout(follow, FOLLOW_AFTER_MS)
    return () => window.clearTimeout(timer)
  }, [pageId, wanted, location.pathname, location.state, navigate])
  return null
}

/**
 * Old and imported links carry 32 hex characters: either our own id without dashes, or the id of the page in the
 * system it was imported from. Our id is tried first, then the source id.
 */
function Resolver({ segment }: { segment: string }) {
  const { t } = useTranslation()
  const { hash, search } = useLocation()
  const id = idInPageSegment(segment)?.id
  const hex = id?.replaceAll('-', '') ?? ''
  const resolved = useQuery({
    queryKey: keys.bySource(hex),
    enabled: Boolean(id),
    queryFn: async ({ signal }) => {
      try {
        const page = await api.page(id!, signal)
        return { id: page.id, title: page.title }
      } catch (error) {
        if (!hasCode(error, 'not_found')) throw error
      }
      const page = await api.pageBySource(hex, signal)
      return { id: page.id, title: page.title }
    },
  })
  if (!id) return <NotFoundPage />
  if (resolved.isError)
    return isMissing(resolved.error) ? (
      <NotFoundPage pageId={id} />
    ) : (
      <LoadErrorPage error={resolved.error} onRetry={() => void resolved.refetch()} />
    )
  if (resolved.data)
    return <Navigate to={`${pagePath(resolved.data.id, resolved.data.title)}${search}${hash}`} replace />
  return (
    <Center mih="60vh">
      <Stack align="center" gap="xs">
        <Loader size="sm" type="dots" />
        <Text fz="sm" c="dimmed">
          {t('app.resolving')}
        </Text>
      </Stack>
    </Center>
  )
}
