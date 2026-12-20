import { Button, Center, Stack, Text, Title } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { Sprout } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, Navigate } from 'react-router'
import { queries } from '../api/queries.ts'
import { useCurrentUser } from '../app/current-user.ts'
import { LoadErrorPage } from '../app/StatusPages.tsx'
import { pagePath } from '../lib/page-url.ts'
import { useRecentPages } from '../lib/recent.ts'
import { PageSkeleton } from '../shell/PageSkeleton.tsx'
import { TopBar } from '../shell/TopBar.tsx'

/** `/` opens the last visited page, otherwise the first page of the first space. */
export function HomeRedirect() {
  const recent = useRecentPages()
  const last = recent.pages[0]
  if (recent.isPending) return <PageSkeleton />
  if (last) return <Navigate to={pagePath(last.id, last.title)} replace />
  return <FirstPage />
}

function FirstPage() {
  const { t } = useTranslation()
  const me = useCurrentUser()
  const spaces = useQuery(queries.spaces())
  const first = spaces.data?.[0]
  const pages = useQuery({ ...queries.children(first?.id ?? '', null), enabled: Boolean(first) })
  if (spaces.isPending || (first && pages.isPending)) return <PageSkeleton />
  if (first && pages.data?.[0]) return <Navigate to={pagePath(pages.data[0].id, pages.data[0].title)} replace />
  if (first) return <Navigate to={`/s/${first.id}`} replace />
  if (!spaces.data) return <LoadErrorPage error={spaces.error} onRetry={() => void spaces.refetch()} />
  return (
    <>
      <TopBar />
      <Center mih="60vh" p="lg">
        <Stack align="center" ta="center" gap="xs" maw={420}>
          <div className="tp-status-icon" aria-hidden>
            <Sprout size={30} />
          </div>
          <Title order={1} fz={24} fw={600}>
            {t('nav.noSpaces')}
          </Title>
          <Text c="dimmed">{me.isAdmin ? t('nav.noSpacesAdmin') : t('nav.noSpacesUser')}</Text>
          {me.isAdmin && (
            <Button component={Link} to="/admin/spaces?new=1" mt="sm">
              {t('nav.newSpace')}
            </Button>
          )}
        </Stack>
      </Center>
    </>
  )
}
