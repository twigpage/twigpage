import { ActionIcon, Anchor, Badge, Button, Group, Stack, Text, Tooltip } from '@mantine/core'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Page } from '@twigpage/schema/api'
import { Copy, Globe, Rocket } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { keys } from '../api/queries.ts'
import { copyText } from '../lib/clipboard.ts'
import { notifyError, notifySuccess } from '../lib/notify.ts'
import { useTime } from '../lib/time.ts'

const statusColor = { queued: 'gray', running: 'blue', succeeded: 'teal', failed: 'red' } as const

/**
 * Where the page is published, under which address, and how the last run went. Shown in the share dialog only when
 * the page belongs to a site. Editors can publish at once instead of waiting for the next automatic run.
 */
export function PublishingInfo({ page }: { page: Page }) {
  const { t } = useTranslation()
  const time = useTime()
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const info = useQuery({
    queryKey: keys.publishingOfPage(page.id),
    queryFn: () => api.pagePublishing(page.id),
    refetchInterval: (query) =>
      query.state.data?.sites.some((s) => s.lastRun?.status === 'running' || s.lastRun?.status === 'queued')
        ? 3000
        : false,
  })
  const sites = info.data?.sites ?? []
  if (sites.length === 0) return null
  const canPublish = page.role === 'edit' || page.role === 'full'

  const publish = async () => {
    setBusy(true)
    try {
      client.setQueryData(keys.publishingOfPage(page.id), await api.publishing.publishPage(page.id))
      notifySuccess(t('share.publishing.queued'))
    } catch (error) {
      notifyError(error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div data-testid="page-publishing">
      <Group justify="space-between" mb={6}>
        <h3 className="tp-label">{t('share.publishing.title')}</h3>
        {canPublish && (
          <Button
            size="compact-xs"
            variant="light"
            leftSection={<Rocket size={13} />}
            loading={busy}
            onClick={() => void publish()}
            data-testid="publish-page"
          >
            {t('share.publishing.now')}
          </Button>
        )}
      </Group>
      <Stack gap={8}>
        {sites.map((site) => (
          <Group key={site.siteId} gap="xs" wrap="nowrap" align="flex-start">
            <Globe size={15} style={{ marginTop: 3, flexShrink: 0 }} />
            <div style={{ minWidth: 0, flex: 1 }}>
              <Group gap={6} wrap="nowrap">
                <Text fz="sm" fw={500} truncate>
                  {site.siteName}
                </Text>
                {site.lastRun && (
                  <Badge size="xs" variant="light" tt="none" color={statusColor[site.lastRun.status]}>
                    {t(`admin.runStatus.${site.lastRun.status}`)}
                  </Badge>
                )}
              </Group>
              {site.url ? (
                <Group gap={2} wrap="nowrap">
                  <Anchor href={site.url} target="_blank" rel="noopener noreferrer" fz="xs" truncate>
                    {site.url}
                  </Anchor>
                  <Tooltip label={t('share.publishing.copy')}>
                    <ActionIcon
                      size="xs"
                      variant="subtle"
                      color="gray"
                      aria-label={t('share.publishing.copy')}
                      onClick={() =>
                        copyText(site.url!).then(() => notifySuccess(t('share.publishing.copied')), notifyError)
                      }
                    >
                      <Copy size={12} />
                    </ActionIcon>
                  </Tooltip>
                </Group>
              ) : null}
              {site.reason && (
                <Text fz="xs" c="dimmed">
                  {site.reason}
                </Text>
              )}
              {site.lastRun?.finishedAt && (
                <Text fz="xs" c="dimmed">
                  {t(site.lastRun.status === 'failed' ? 'share.publishing.lastAttempt' : 'share.publishing.lastRun', {
                    when: time.relative(site.lastRun.finishedAt),
                  })}
                </Text>
              )}
              {site.lastRun?.status === 'failed' && site.lastRun.error && (
                <Text fz="xs" c="red">
                  {site.lastRun.error}
                </Text>
              )}
            </div>
          </Group>
        ))}
      </Stack>
    </div>
  )
}
