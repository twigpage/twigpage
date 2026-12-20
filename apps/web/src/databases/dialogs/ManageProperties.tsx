import { ActionIcon, Button, Divider, Group, Stack, Switch, Text, Tooltip, UnstyledButton } from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { useQuery } from '@tanstack/react-query'
import { Lock, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { modalsConfirm } from '../../lib/confirm.tsx'
import { Modal } from '../../lib/Modal.tsx'
import { PHONE_QUERY } from '../../shell/Layout.tsx'
import { usePropertyActions, useViewActions } from '../actions.ts'
import { dbApi } from '../api.ts'
import { useDb, useView } from '../context.tsx'
import { dbKeys } from '../data.ts'
import { PropertyIcon } from '../properties/icons.tsx'
import { useScreen } from '../screen.ts'

/**
 * All properties of the database in one place: which the current view shows, edit, delete, and restore deleted ones.
 * Deleted properties keep their values on the server until they are purged, so restoring brings them back intact.
 */
export function ManageProperties({ opened, onClose }: { opened: boolean; onClose(): void }) {
  const { t } = useTranslation()
  const { database } = useDb()
  const { view } = useView()
  const screen = useScreen()
  const isPhone = useMediaQuery(PHONE_QUERY)
  const actions = usePropertyActions(database.id)
  const { patchView } = useViewActions(database.id)
  const deleted = useQuery({
    queryKey: dbKeys.deleted(database.id),
    queryFn: () => dbApi.deletedProperties(database.id),
    enabled: opened,
  })
  const shown = new Set(view.config.columns.map((c) => c.field))

  const toggle = (field: string, shown: boolean) => void patchView(view.id, { columns: [{ field, shown }] })

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={t('databases.manage.title')}
      size={560}
      fullScreen={isPhone}
      centered
    >
      <Stack gap={2} data-testid="manage-properties-dialog">
        {database.properties.map((prop) => (
          <Group key={prop.id} gap="xs" wrap="nowrap" className="tp-manage-row" data-testid="manage-property">
            <PropertyIcon type={prop.type} />
            <UnstyledButton className="tp-manage-name" onClick={() => screen.editProperty({ mode: 'edit', prop })}>
              <Text fz="sm" truncate>
                {prop.name}
              </Text>
              {prop.description && (
                <Text fz="xs" c="dimmed" truncate>
                  {prop.description}
                </Text>
              )}
            </UnstyledButton>
            {prop.internal && (
              <Tooltip label={t('databases.property.internalHint')}>
                <Lock size={14} aria-label={t('databases.property.internal')} />
              </Tooltip>
            )}
            <Switch
              size="xs"
              checked={shown.has(prop.id)}
              onChange={(e) => toggle(prop.id, e.currentTarget.checked)}
              aria-label={t('databases.manage.showInView', { name: prop.name })}
            />
            <Tooltip label={t('databases.property.delete')}>
              <ActionIcon
                variant="subtle"
                color="gray"
                aria-label={`${t('databases.property.delete')}: ${prop.name}`}
                onClick={() =>
                  modalsConfirm({
                    title: t('databases.property.deleteTitle'),
                    message: t('databases.property.deleteMessage', { name: prop.name }),
                    confirmLabel: t('common.delete'),
                    danger: true,
                    onConfirm: () => void actions.remove(prop.id),
                  })
                }
                data-testid="manage-delete"
              >
                <Trash2 size={15} />
              </ActionIcon>
            </Tooltip>
          </Group>
        ))}
        {database.properties.length === 0 && (
          <Text fz="sm" c="dimmed" py="xs">
            {t('databases.manage.none')}
          </Text>
        )}
        <Button
          variant="subtle"
          color="gray"
          justify="flex-start"
          leftSection={<Plus size={15} />}
          onClick={() => screen.editProperty({ mode: 'create', view })}
          mt={4}
        >
          {t('databases.property.new')}
        </Button>
        {(deleted.data?.length ?? 0) > 0 && (
          <>
            <Divider my="sm" label={t('databases.manage.deleted')} labelPosition="left" />
            {deleted.data!.map((prop) => (
              <Group key={prop.id} gap="xs" wrap="nowrap" className="tp-manage-row" data-testid="deleted-property">
                <PropertyIcon type={prop.type} />
                <Text fz="sm" c="dimmed" style={{ flex: 1 }} truncate>
                  {prop.name}
                </Text>
                <Button
                  size="compact-xs"
                  variant="light"
                  leftSection={<RotateCcw size={13} />}
                  onClick={() => void actions.restore(prop.id)}
                  data-testid="restore-property"
                >
                  {t('databases.manage.restore')}
                </Button>
              </Group>
            ))}
          </>
        )}
      </Stack>
    </Modal>
  )
}
