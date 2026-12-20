import { Avatar, Button, Group, Skeleton, Stack, Text } from '@mantine/core'
import { useInfiniteQuery } from '@tanstack/react-query'
import type { Database, PropertyLogEntry } from '@twigpage/schema/api'
import { Bot } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useTime } from '../../lib/time.ts'
import { dbApi } from '../api.ts'
import { dbKeys } from '../data.ts'
import { type CellValue, emptyRefs, textOf } from '../model/values.ts'

/** Who changed which value of a row, and from what to what. Newest first. */
export function ChangeLog({ pageId, database }: { pageId: string; database: Database }) {
  const { t, i18n } = useTranslation()
  const time = useTime()
  const log = useInfiniteQuery({
    queryKey: dbKeys.log(pageId),
    queryFn: ({ pageParam }) => dbApi.log(pageId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
  })
  if (log.isPending)
    return (
      <Stack gap={6} py="xs">
        <Skeleton h={12} w="70%" radius="xl" />
        <Skeleton h={12} w="55%" radius="xl" />
      </Stack>
    )
  const entries = log.data?.pages.flatMap((p) => p.items) ?? []
  if (entries.length === 0)
    return (
      <Text fz="sm" c="dimmed" py="xs">
        {t('databases.row.noChanges')}
      </Text>
    )
  const show = (entry: PropertyLogEntry, value: PropertyLogEntry['oldValue']) => {
    if (value === null || (Array.isArray(value) && value.length === 0)) return '—'
    const prop = database.properties.find((p) => p.id === entry.field) ?? null
    if (!prop) return typeof value === 'string' ? value : JSON.stringify(value)
    const text = textOf(value as CellValue, prop, { refs: emptyRefs(), language: i18n.language, yes: '✓', no: '☐' })
    if (text) return text
    // People and pages are only known by id here; their number still says what happened.
    return Array.isArray(value) ? t('databases.row.items', { count: value.length }) : String(value)
  }
  return (
    <Stack gap={8} py="xs" className="tp-change-log" data-testid="change-log">
      {entries.map((entry) => (
        <Group key={entry.id} gap="sm" wrap="nowrap" align="flex-start">
          {entry.author.agent ? (
            <Avatar size={22} radius="xl" color="gray">
              <Bot size={13} />
            </Avatar>
          ) : (
            <Avatar
              size={22}
              radius="xl"
              src={entry.author.user?.avatarUrl}
              name={entry.author.user?.name}
              color="initials"
            />
          )}
          <div className="tp-log-text">
            <Text fz="sm">
              <b>{entry.author.user?.name ?? t('common.unknownUser')}</b>{' '}
              {t('databases.row.changed', { field: entry.field === 'title' ? t('databases.title') : entry.fieldName })}
            </Text>
            <Text fz="xs" c="dimmed" className="tp-log-values">
              <span className="tp-log-old">{show(entry, entry.oldValue)}</span> →{' '}
              <span>{show(entry, entry.newValue)}</span>
            </Text>
            <Text fz="xs" c="dimmed">
              {time.relative(entry.at)}
            </Text>
          </div>
        </Group>
      ))}
      {log.hasNextPage && (
        <Button
          size="compact-xs"
          variant="subtle"
          color="gray"
          onClick={() => void log.fetchNextPage()}
          loading={log.isFetchingNextPage}
        >
          {t('common.loadMore')}
        </Button>
      )}
    </Stack>
  )
}
