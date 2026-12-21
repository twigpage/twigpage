import { Anchor, Button, Group, Select, Stack, Table, Text } from '@mantine/core'
import { useInfiniteQuery } from '@tanstack/react-query'
import type { AuditEntry } from '@twigpage/schema/api'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { api } from '../api/client.ts'
import { keys } from '../api/queries.ts'
import { ListTable } from '../lib/ListTable.tsx'
import { pagePath } from '../lib/page-url.ts'
import { useTime } from '../lib/time.ts'
import { PanelHeader } from '../shell/SectionLayout.tsx'
import { auditDetails } from './auditDetails.ts'
import { QueryState } from './common.tsx'

/** Everything the server records, grouped for the filter. The texts are in `admin.auditActions`. */
export const AUDIT_ACTIONS = {
  people: [
    'user.created',
    'user.renamed',
    'user.disabled',
    'user.enabled',
    'user.admin_granted',
    'user.admin_revoked',
    'user.sessions_ended',
    'user.service_account_created',
    'group.created',
    'group.updated',
    'group.deleted',
    'group.member_added',
    'group.member_removed',
    'token.created',
    'token.revoked',
  ],
  content: [
    'space.created',
    'space.updated',
    'space.access_changed',
    'space.deleted',
    'space.restored',
    'space.purged',
    'page.access_changed',
    'page.access_inherited',
    'page.version_restored',
    'page.deleted',
    'page.restored',
    'page.purged',
    'admin.access_granted',
    'admin.access_override',
  ],
  connections: [
    'webhook.created',
    'webhook.updated',
    'webhook.deleted',
    'webhook.disabled',
    'webhook.secret_replaced',
    'webhook.delivery_retried',
    'publish.site_created',
    'publish.site_changed',
    'publish.site_deleted',
    'publish.old_files_removed',
    'publish.old_files_left',
    'import.started',
    'import.cancelled',
  ],
} as const

export function AuditLog() {
  const { t } = useTranslation()
  const time = useTime()
  const [action, setAction] = useState<string | null>(null)
  const log = useInfiniteQuery({
    queryKey: keys.admin('audit', action ?? ''),
    queryFn: ({ pageParam }) => api.admin.audit({ cursor: pageParam, action: action ?? undefined }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  })
  // A newer server may record something this version has no text for. Its code is better than nothing.
  const actionText = (code: string) => t(`admin.auditActions.${code}`, { defaultValue: code })
  return (
    <Stack gap="lg">
      <PanelHeader title={t('admin.audit')} description={t('admin.auditIntro')} />
      <Select
        searchable
        clearable
        placeholder={t('admin.auditFilter')}
        aria-label={t('admin.auditFilter')}
        nothingFoundMessage={t('common.nothingFound')}
        value={action}
        onChange={setAction}
        data={Object.entries(AUDIT_ACTIONS).map(([group, codes]) => ({
          group: t(`admin.auditGroups.${group}`),
          items: codes.map((code) => ({ value: code, label: actionText(code) })),
        }))}
        maw={360}
        data-testid="audit-filter"
      />
      <QueryState query={log} empty={t('admin.noAudit')} isEmpty={(d) => d.pages.every((p) => p.items.length === 0)}>
        {(data) => (
          <>
            <ListTable
              head={[
                t('admin.auditAction'),
                t('admin.auditTarget'),
                t('admin.auditActor'),
                t('admin.auditIp'),
                t('admin.auditTime'),
              ]}
              widths={['36%', '20%', '14%', '12%', '18%']}
            >
              {data.pages
                .flatMap((p) => p.items)
                .map((entry) => (
                  <Table.Tr key={entry.id} data-testid="audit-entry">
                    <Table.Td>
                      <Details entry={entry} text={actionText(entry.action)} />
                    </Table.Td>
                    <Table.Td>
                      <Target entry={entry} />
                    </Table.Td>
                    <Table.Td>
                      <Text fz="sm">{entry.actor?.name ?? t('admin.system')}</Text>
                    </Table.Td>
                    <Table.Td data-label={t('admin.auditIp')} data-testid="audit-ip">
                      {/* Missing for what the server did by itself, and for entries from before addresses were kept. */}
                      <Text fz="sm" c={entry.ip ? undefined : 'dimmed'}>
                        {entry.ip ?? '–'}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Text fz="sm" c="dimmed" style={{ whiteSpace: 'nowrap' }} data-testid="audit-time">
                        {time.date(entry.at, 'seconds')}
                      </Text>
                    </Table.Td>
                  </Table.Tr>
                ))}
            </ListTable>
            {log.hasNextPage && (
              <Group justify="center">
                <Button variant="subtle" loading={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
                  {t('common.loadMore')}
                </Button>
              </Group>
            )}
          </>
        )}
      </QueryState>
    </Stack>
  )
}

/** The action, and below it what the entry recorded, in plain words. */
function Details({ entry, text }: { entry: AuditEntry; text: string }) {
  const { t } = useTranslation()
  const time = useTime()
  const details = auditDetails(entry, t, (value) => time.date(value, true))
  return (
    <>
      <Text fz="sm">{text}</Text>
      {details.length > 0 && (
        <Text fz="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }} data-testid="audit-details">
          {details.join(' · ')}
        </Text>
      )}
    </>
  )
}

function Target({ entry }: { entry: AuditEntry }) {
  const { t } = useTranslation()
  // Pages are named by their title at the time; older entries have none. A page deleted for good has nothing to open.
  if (entry.targetKind === 'page' && entry.targetId && entry.action !== 'page.purged') {
    return (
      <Anchor component={Link} to={pagePath(entry.targetId, null)} fz="sm">
        {entry.targetName ?? t('admin.auditOpenPage')}
      </Anchor>
    )
  }
  return (
    <Text fz="sm" c={entry.targetName ? undefined : 'dimmed'}>
      {entry.targetName ?? '–'}
    </Text>
  )
}
