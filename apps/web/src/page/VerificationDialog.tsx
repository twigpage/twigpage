import { Avatar, Button, CloseButton, Group, Select, Stack, Text } from '@mantine/core'
import { useQueryClient } from '@tanstack/react-query'
import { type Page, roleAtLeast, type UserRef } from '@twigpage/schema/api'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { keys } from '../api/queries.ts'
import { useCurrentUser } from '../app/current-user.ts'
import { useWhileOpen } from '../lib/gone.ts'
import { Modal } from '../lib/Modal.tsx'
import { notifyError, notifySuccess } from '../lib/notify.ts'
import { PeoplePicker } from '../lib/PeoplePicker.tsx'
import { useTime } from '../lib/time.ts'

const DURATIONS = ['30', '90', '180', '365', 'forever'] as const

export function VerificationDialog({ page, opened, onClose }: { page: Page; opened: boolean; onClose(): void }) {
  const { t } = useTranslation()
  return (
    <Modal opened={opened} onClose={onClose} title={t('verification.title')} size={460}>
      {opened && <VerificationForm page={page} onClose={onClose} />}
    </Modal>
  )
}

function VerificationForm({ page, onClose }: { page: Page; onClose(): void }) {
  const { t } = useTranslation()
  const close = useWhileOpen(onClose)
  const time = useTime()
  const me = useCurrentUser()
  const client = useQueryClient()
  const v = page.verification
  const [owner, setOwner] = useState<UserRef | null>(v?.owner ?? me.user)
  const [duration, setDuration] = useState<string>('90')
  const [busy, setBusy] = useState(false)
  const canEdit = roleAtLeast(page.role, 'edit')

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    try {
      await action()
      await client.invalidateQueries({ queryKey: keys.page(page.id) })
      notifySuccess(t('verification.saved'))
      close()
    } catch (error) {
      notifyError(error)
    } finally {
      setBusy(false)
    }
  }
  const save = (verified: boolean) =>
    run(() =>
      api.setVerification(page.id, {
        ownerId: owner!.id,
        verified,
        expiresInDays: duration === 'forever' ? null : Number(duration),
      }),
    )

  return (
    <Stack gap="md">
      <Text fz="sm" c="dimmed">
        {t('verification.intro')}
      </Text>
      {v && (
        <div>
          <Text fz="sm">
            {v.state === 'verified'
              ? t('verification.badgeVerified', {
                  name: v.verifiedBy?.name ?? t('common.unknownUser'),
                  time: v.verifiedAt ? time.relative(v.verifiedAt) : '',
                })
              : v.state === 'expired'
                ? t('verification.badgeExpired', { time: v.expiresAt ? time.relative(v.expiresAt) : '' })
                : t('verification.badgeUnverified')}
            {v.state === 'verified' && v.expiresAt
              ? ` · ${t('verification.badgeExpires', { date: time.date(v.expiresAt) })}`
              : ''}
          </Text>
          {canEdit && (
            <Group gap={4} mt={4} ml={-8}>
              {v.state === 'verified' && owner && (
                <Button
                  size="compact-sm"
                  variant="subtle"
                  color="gray"
                  disabled={busy}
                  onClick={() => void save(false)}
                >
                  {t('verification.unverify')}
                </Button>
              )}
              <Button
                size="compact-sm"
                variant="subtle"
                color="red"
                disabled={busy}
                onClick={() => run(() => api.removeVerification(page.id))}
              >
                {t('verification.remove')}
              </Button>
            </Group>
          )}
        </div>
      )}
      <div>
        <Text fz="sm" fw={500} mb={6}>
          {t('verification.owner')}
        </Text>
        {owner ? (
          <Group justify="space-between" className="tp-chip-row">
            <Group gap="sm">
              <Avatar src={owner.avatarUrl} size={26} radius="xl" name={owner.name} color="initials" />
              <Text fz="sm">{owner.name}</Text>
            </Group>
            {canEdit && <CloseButton size="sm" aria-label={t('common.remove')} onClick={() => setOwner(null)} />}
          </Group>
        ) : (
          <PeoplePicker
            placeholder={t('verification.ownerPlaceholder')}
            onPick={(pick) => pick.kind === 'user' && setOwner(pick.user)}
          />
        )}
      </div>
      <Select
        label={t('verification.expiresIn')}
        value={duration}
        onChange={(value) => value && setDuration(value)}
        allowDeselect={false}
        disabled={!canEdit}
        data={DURATIONS.map((d) => ({
          value: d,
          label: d === 'forever' ? t('verification.forever') : t('verification.days', { count: Number(d) }),
        }))}
      />
      {canEdit && (
        <Group justify="flex-end" mt="xs">
          <Button disabled={!owner} loading={busy} onClick={() => void save(true)} data-testid="verify-now">
            {t('verification.verify')}
          </Button>
        </Group>
      )}
    </Stack>
  )
}
