import { Button, Group, Loader, Popover, ScrollArea, Stack, Text, UnstyledButton } from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Notification, NotificationList } from '@twigpage/schema/api'
import { BellOff, CheckCheck } from 'lucide-react'
import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { api } from '../api/client.ts'
import { keys, queries } from '../api/queries.ts'
import { notifyError } from '../lib/notify.ts'
import { PageIcon } from '../lib/PageIcon.tsx'
import { PersonAvatar } from '../lib/PersonAvatar.tsx'
import { pagePath } from '../lib/page-url.ts'
import { useTime } from '../lib/time.ts'
import { PHONE_QUERY } from '../shell/Layout.tsx'

interface Props {
  children: ReactElement
  opened: boolean
  onChange(opened: boolean): void
}

export function NotificationsPanel({ children, opened, onChange }: Props) {
  // On a phone the sidebar fills most of the screen, so there is no room beside it.
  const isPhone = useMediaQuery(PHONE_QUERY, false, { getInitialValueInEffect: false })
  return (
    <Popover
      opened={opened}
      onChange={onChange}
      position={isPhone ? 'bottom-start' : 'right-start'}
      width="min(380px, calc(100vw - 16px))"
      shadow="lg"
      offset={8}
      trapFocus
    >
      <Popover.Target>{children}</Popover.Target>
      <Popover.Dropdown p={0}>{opened && <NotificationItems onClose={() => onChange(false)} />}</Popover.Dropdown>
    </Popover>
  )
}

function NotificationItems({ onClose }: { onClose(): void }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const list = useQuery(queries.notifications())

  const markRead = async (body: { ids?: string[]; all?: boolean }) => {
    const before = client.getQueryData<NotificationList>(keys.notifications())
    const now = new Date().toISOString()
    client.setQueryData<NotificationList>(keys.notifications(), (data) =>
      data
        ? {
            ...data,
            unread: body.all ? 0 : Math.max(0, data.unread - (body.ids?.length ?? 0)),
            items: data.items.map((n) =>
              body.all || body.ids?.includes(n.id) ? { ...n, readAt: n.readAt ?? now } : n,
            ),
          }
        : data,
    )
    try {
      await api.markRead(body)
    } catch (error) {
      client.setQueryData(keys.notifications(), before)
      notifyError(error)
    }
  }

  return (
    <div data-testid="notifications-panel">
      <Group justify="space-between" px="md" py="sm" className="tp-panel-header">
        <Text fw={600} fz="sm">
          {t('notifications.title')}
        </Text>
        {Boolean(list.data?.unread) && (
          <Button
            size="compact-xs"
            variant="subtle"
            leftSection={<CheckCheck size={14} />}
            onClick={() => void markRead({ all: true })}
          >
            {t('notifications.markAllRead')}
          </Button>
        )}
      </Group>
      <ScrollArea.Autosize mah={460} type="auto">
        {list.isPending ? (
          <Group justify="center" py="xl">
            <Loader size="sm" type="dots" />
          </Group>
        ) : list.isError ? (
          <Text c="red" fz="sm" p="md">
            {t('errors.generic')}
          </Text>
        ) : list.data.items.length === 0 ? (
          <Stack align="center" gap={6} py={36} c="dimmed">
            <BellOff size={22} strokeWidth={1.5} />
            <Text fz="sm">{t('notifications.empty')}</Text>
          </Stack>
        ) : (
          <ul className="tp-notification-list">
            {list.data.items.map((item) => (
              <li key={item.id}>
                <NotificationItem
                  item={item}
                  onOpen={() => {
                    if (!item.readAt) void markRead({ ids: [item.id] })
                    onClose()
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </ScrollArea.Autosize>
    </div>
  )
}

function NotificationItem({ item, onOpen }: { item: Notification; onOpen(): void }) {
  const { t } = useTranslation()
  const time = useTime()
  const navigate = useNavigate()
  const name = item.author.user?.name ?? t('common.unknownUser')
  return (
    <UnstyledButton
      className="tp-notification"
      data-unread={!item.readAt || undefined}
      onClick={() => {
        onOpen()
        if (item.page) navigate(pagePath(item.page.id, item.page.title, item.blockId))
        // These belong to no page, and only administrators get them.
        else if (item.kind === 'publish_failed' || item.kind === 'publish_emptied') navigate('/admin/publishing')
      }}
    >
      <PersonAvatar user={item.author.user} size={28} />
      <div className="tp-notification-body">
        <Text fz="sm" lh={1.35}>
          {t(`notifications.kinds.${item.kind}`, { name })}
        </Text>
        {item.page && (
          <Group gap={4} wrap="nowrap" mt={2}>
            <PageIcon icon={item.page.icon} size={14} />
            <Text fz="xs" fw={500} truncate>
              {item.page.title || t('common.untitled')}
            </Text>
          </Group>
        )}
        {item.excerpt && (
          <Text fz="xs" c="dimmed" lineClamp={2} mt={2}>
            {item.excerpt}
          </Text>
        )}
        <Text fz="xs" c="dimmed" mt={4}>
          {time.relative(item.createdAt)}
        </Text>
      </div>
      {!item.readAt && <span className="tp-unread-dot" aria-hidden />}
    </UnstyledButton>
  )
}
