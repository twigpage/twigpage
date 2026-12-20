import { Button, Group, Stack, Table, Text, Title } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { DeletedSpace } from '@twigpage/schema/api'
import { Trash2, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { isApiError } from '../api/errors.ts'
import { keys, queries } from '../api/queries.ts'
import { IconAction } from '../lib/IconAction.tsx'
import { ListTable } from '../lib/ListTable.tsx'
import { Modal } from '../lib/Modal.tsx'
import { notifyError, notifySuccess } from '../lib/notify.ts'
import { once } from '../lib/once.ts'
import { useTime } from '../lib/time.ts'
import { ConfirmName } from './ConfirmName.tsx'

/** Below the list of spaces, and only there while something is deleted. */
export function DeletedSpaces() {
  const { t } = useTranslation()
  const spaces = useQuery(queries.deletedSpaces()).data ?? []
  const [purging, setPurging] = useState<DeletedSpace | null>(null)
  if (spaces.length === 0) return null
  return (
    <Stack gap="sm" mt="lg" data-testid="deleted-spaces">
      <div>
        <Title order={2} fz="md" fw={600}>
          {t('admin.deletedSpaces')}
        </Title>
        <Text fz="sm" c="dimmed">
          {t('admin.deletedSpacesIntro')}
        </Text>
      </div>
      <ListTable>
        {spaces.map((space) => (
          <DeletedRow key={space.id} space={space} onPurge={() => setPurging(space)} />
        ))}
      </ListTable>
      <Modal opened={Boolean(purging)} onClose={() => setPurging(null)} title={t('admin.purgeSpaceTitle')}>
        {purging && <PurgeSpace space={purging} onClose={() => setPurging(null)} />}
      </Modal>
    </Stack>
  )
}

function DeletedRow({ space, onPurge }: { space: DeletedSpace; onPurge(): void }) {
  const { t } = useTranslation()
  const time = useTime()
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const restore = async () => {
    setBusy(true)
    try {
      const { name } = await api.admin.restoreSpace(space.id)
      notifySuccess(t(name === space.name ? 'admin.spaceRestored' : 'admin.spaceRestoredAs', { name }))
    } catch (error) {
      notifyError(error)
    }
    // Also after an error: somebody else may have been faster.
    await client.invalidateQueries({ queryKey: keys.spaces() })
    setBusy(false)
  }
  const when = time.relative(space.deletedAt)
  const about = [
    space.deletedBy
      ? t('trash.deletedBy', { name: space.deletedBy.name, time: when })
      : t('trash.deletedAt', { time: when }),
    t('admin.deletedSpacePages', { count: space.pageCount }),
  ]
  return (
    <Table.Tr data-testid="deleted-space">
      <Table.Td>
        <Group gap="sm" wrap="nowrap">
          <Text fz={20} w={28} ta="center" aria-hidden>
            {space.icon ?? '📁'}
          </Text>
          <div style={{ minWidth: 0 }}>
            <Text fz="sm" fw={500}>
              {space.name}
            </Text>
            <Text fz="xs" c="dimmed">
              {about.join(' · ')}
            </Text>
          </div>
        </Group>
      </Table.Td>
      <Table.Td ta="right">
        {space.purging ? (
          <Text fz="sm" c="dimmed">
            {t('admin.purgingSpace')}
          </Text>
        ) : (
          <Group gap={4} justify="flex-end" wrap="nowrap">
            <Button
              size="compact-sm"
              variant="subtle"
              leftSection={<Undo2 size={14} />}
              loading={busy}
              onClick={() => void once(`restore space ${space.id}`, restore)}
              aria-label={`${t('trash.restore')}: ${space.name}`}
            >
              {t('trash.restore')}
            </Button>
            <IconAction icon={Trash2} label={t('trash.purge')} of={space.name} danger onClick={onPurge} />
          </Group>
        )}
      </Table.Td>
    </Table.Tr>
  )
}

/** A website publishes a page of the space: the server refuses and names it. */
function siteIn(error: unknown): string | null {
  const details = isApiError(error) ? error.details : null
  return typeof details === 'object' && details && 'site' in details ? String(details.site) : null
}

function PurgeSpace({ space, onClose }: { space: DeletedSpace; onClose(): void }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const purge = async (typed: string) => {
    try {
      await api.admin.purgeSpace(space.id, typed)
      notifySuccess(t('admin.purgeSpaceStarted', { name: space.name }))
      return true
    } catch (error) {
      const site = siteIn(error)
      if (site === null) notifyError(error)
      else notifications.show({ color: 'red', message: t('admin.purgeSpaceSite', { site }), autoClose: 8000 })
      return false
    } finally {
      void client.invalidateQueries({ queryKey: keys.spaces() })
    }
  }
  return (
    <ConfirmName
      id={space.id}
      name={space.name}
      message={t('admin.purgeSpaceConfirm', { name: space.name, count: space.pageCount })}
      action={t('trash.purge')}
      run={purge}
      onClose={onClose}
    />
  )
}
