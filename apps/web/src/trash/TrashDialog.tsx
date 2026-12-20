import { ActionIcon, Button, Group, Loader, Stack, Text, TextInput, Tooltip } from '@mantine/core'
import { useDebouncedValue } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'
import { type InfiniteData, keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import type { TrashItem } from '@twigpage/schema/api'
import { Search, Trash2, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { api } from '../api/client.ts'
import { keys, queries } from '../api/queries.ts'
import { useCurrentUser } from '../app/current-user.ts'
import { stillHere } from '../lib/attention.ts'
import { modalsConfirm } from '../lib/confirm.tsx'
import { useOpen } from '../lib/gone.ts'
import { Modal } from '../lib/Modal.tsx'
import { notifyError } from '../lib/notify.ts'
import { PageIcon } from '../lib/PageIcon.tsx'
import { pagePath } from '../lib/page-url.ts'
import { useTime } from '../lib/time.ts'
import { useUi } from '../shell/ui-store.ts'
import { useRestorePage } from '../tree/actions.tsx'

export function TrashDialog() {
  const { t } = useTranslation()
  const open = useUi((s) => s.dialog === 'trash')
  const openDialog = useUi((s) => s.openDialog)
  return (
    <Modal opened={open} onClose={() => openDialog(null)} size={600} title={t('trash.title')}>
      {open && <TrashBody onClose={() => openDialog(null)} />}
    </Modal>
  )
}

function TrashBody({ onClose }: { onClose(): void }) {
  const { t } = useTranslation()
  const [filter, setFilter] = useState('')
  const [q] = useDebouncedValue(filter.trim(), 200)
  const trash = useInfiniteQuery({ ...queries.trash(q), placeholderData: keepPreviousData })
  const spaces = useQuery(queries.spaces()).data ?? []
  const items = trash.data?.pages.flat() ?? []
  return (
    <Stack gap="sm" data-testid="trash-dialog">
      <Text fz="sm" c="dimmed">
        {t('trash.intro')}
      </Text>
      <TextInput
        data-autofocus
        leftSection={<Search size={16} />}
        placeholder={t('trash.filter')}
        aria-label={t('trash.filter')}
        value={filter}
        onChange={(e) => setFilter(e.currentTarget.value)}
      />
      {trash.isPending ? (
        <Group justify="center" py="xl">
          <Loader size="sm" type="dots" />
        </Group>
      ) : trash.isError ? (
        <Text c="red" fz="sm">
          {t('errors.generic')}
        </Text>
      ) : items.length === 0 ? (
        <Stack align="center" gap={6} py={36} c="dimmed">
          <Trash2 size={22} strokeWidth={1.5} />
          <Text fz="sm">{q ? t('move.noResults') : t('trash.empty')}</Text>
        </Stack>
      ) : (
        <ul className="tp-trash-list">
          {items.map((item) => (
            <TrashRow
              key={item.id}
              item={item}
              spaceName={spaces.find((s) => s.id === item.spaceId)?.name ?? ''}
              onOpen={onClose}
            />
          ))}
        </ul>
      )}
      {trash.hasNextPage && (
        <Button
          variant="subtle"
          size="compact-sm"
          loading={trash.isFetchingNextPage}
          onClick={() => void trash.fetchNextPage()}
        >
          {t('common.loadMore')}
        </Button>
      )}
    </Stack>
  )
}

function TrashRow({ item, spaceName, onOpen }: { item: TrashItem; spaceName: string; onOpen(): void }) {
  const { t } = useTranslation()
  const time = useTime()
  const client = useQueryClient()
  const navigate = useNavigate()
  const me = useCurrentUser()
  const restore = useRestorePage()
  const [busy, setBusy] = useState(false)
  const open = useOpen()
  const title = item.title || t('common.untitled')

  const removeLocally = () =>
    client.setQueriesData<InfiniteData<TrashItem[], string | undefined>>(
      { queryKey: keys.trash() },
      (data) => data && { ...data, pages: data.pages.map((page) => page.filter((i) => i.id !== item.id)) },
    )

  const putBack = async () => {
    const here = stillHere()
    setBusy(true)
    const page = await restore(item.id, item.title)
    setBusy(false)
    if (!page) return
    removeLocally()
    // Who has closed the trash or gone on meanwhile stays where they are; the message says that it is back.
    if (!open.current || !here()) return
    onOpen()
    navigate(pagePath(page.id, page.title))
  }

  const purge = () =>
    modalsConfirm({
      title: t('trash.purgeConfirmTitle'),
      message: t('trash.purgeConfirm', { title }),
      confirmLabel: t('trash.purge'),
      danger: true,
      onConfirm: async () => {
        try {
          await api.purge(item.id)
          removeLocally()
          notifications.show({ message: t('trash.purged'), autoClose: 2000 })
        } catch (error) {
          notifyError(error)
        }
      },
    })

  return (
    <li className="tp-trash-row" data-testid="trash-item" data-title={item.title}>
      <PageIcon icon={item.icon} kind={item.kind} size={18} />
      <div className="tp-trash-text">
        <Text fz="sm" fw={500} truncate>
          {title}
        </Text>
        <Text fz="xs" c="dimmed" truncate>
          {[
            spaceName,
            item.deletedBy
              ? t('trash.deletedBy', { name: item.deletedBy.name, time: time.relative(item.deletedAt) })
              : t('trash.deletedAt', { time: time.relative(item.deletedAt) }),
            item.pageCount > 1 ? t('trash.subPages', { count: item.pageCount - 1 }) : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </Text>
      </div>
      <Group gap={4} wrap="nowrap">
        <Button
          size="compact-sm"
          variant="light"
          leftSection={<Undo2 size={14} />}
          loading={busy}
          onClick={() => void putBack()}
          visibleFrom="xs"
        >
          {t('trash.restore')}
        </Button>
        <ActionIcon
          variant="light"
          loading={busy}
          onClick={() => void putBack()}
          hiddenFrom="xs"
          aria-label={`${t('trash.restore')}: ${title}`}
        >
          <Undo2 size={16} />
        </ActionIcon>
        {me.isAdmin && (
          <Tooltip label={t('trash.purge')}>
            <ActionIcon variant="subtle" color="red" onClick={purge} aria-label={`${t('trash.purge')}: ${title}`}>
              <Trash2 size={16} />
            </ActionIcon>
          </Tooltip>
        )}
      </Group>
    </li>
  )
}
