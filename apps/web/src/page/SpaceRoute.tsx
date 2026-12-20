import { Button, Group, Stack, Text, Title } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { roleAtLeast } from '@twigpage/schema/api'
import { Plus } from 'lucide-react'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useParams } from 'react-router'
import { errorKey } from '../api/errors.ts'
import { queries } from '../api/queries.ts'
import { LoadErrorPage, NotFoundPage } from '../app/StatusPages.tsx'
import { PageIcon } from '../lib/PageIcon.tsx'
import { pagePath } from '../lib/page-url.ts'
import { PageSkeleton } from '../shell/PageSkeleton.tsx'
import { TopBar } from '../shell/TopBar.tsx'
import { useCreatePage } from '../tree/actions.tsx'

/** Overview of a space: its description and top-level pages. */
export function SpaceRoute() {
  const { t } = useTranslation()
  const { spaceId = '' } = useParams()
  const spaces = useQuery(queries.spaces())
  const space = spaces.data?.find((s) => s.id === spaceId)
  const pages = useQuery({ ...queries.children(spaceId, null), enabled: Boolean(space) })
  const create = useCreatePage()
  useEffect(() => {
    if (space) document.title = space.name
  }, [space])

  if (spaces.isPending) return <PageSkeleton />
  // Without an answer nobody knows whether the space is there.
  if (!space && spaces.isError) return <LoadErrorPage error={spaces.error} onRetry={() => void spaces.refetch()} />
  if (!space) return <NotFoundPage />
  const canCreate = roleAtLeast(space.role, 'edit')
  return (
    <>
      <TopBar crumbs={[{ label: space.name }]} />
      <div className="tp-page-content">
        <Stack gap="xs" pt={56} pb="lg">
          {space.icon && (
            <Text fz={44} lh={1} aria-hidden>
              {space.icon}
            </Text>
          )}
          <Title order={1} className="tp-page-title-static">
            {space.name}
          </Title>
          {space.description && <Text c="dimmed">{space.description}</Text>}
        </Stack>
        {pages.data && pages.data.length === 0 && (
          <Text c="dimmed" fz="sm" mb="md">
            {canCreate ? t('tree.emptyHint') : t('tree.empty')}
          </Text>
        )}
        {pages.isError && !pages.data && (
          <Group gap="xs" mb="md" data-testid="space-pages-error">
            <Text c="dimmed" fz="sm">
              {t(errorKey(pages.error))}
            </Text>
            <Button size="compact-sm" variant="light" onClick={() => void pages.refetch()}>
              {t('common.retry')}
            </Button>
          </Group>
        )}
        {/* Above the list: a space can have hundreds of pages. */}
        {canCreate && (
          <Button
            variant="light"
            mb="lg"
            leftSection={<Plus size={16} />}
            onClick={() => void create({ spaceId, parentId: null })}
          >
            {t('nav.newPage')}
          </Button>
        )}
        <div className="tp-space-pages">
          {pages.data?.map((page) => (
            <Link key={page.id} to={pagePath(page.id, page.title)} className="tp-space-card">
              <span className="tp-flat-icon">
                <PageIcon icon={page.icon} kind={page.kind} size={18} />
              </span>
              <span className="tp-tree-title" data-untitled={!page.title || undefined}>
                {page.title || t('common.untitled')}
              </span>
            </Link>
          ))}
        </div>
      </div>
    </>
  )
}
