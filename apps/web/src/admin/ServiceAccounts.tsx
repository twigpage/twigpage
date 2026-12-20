import { Avatar, Button, Group, Stack, Table, Text, TextInput } from '@mantine/core'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { AdminUser, ApiToken } from '@twigpage/schema/api'
import { KeyRound, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { keys } from '../api/queries.ts'
import { modalsConfirm } from '../lib/confirm.tsx'
import { useWhileOpen } from '../lib/gone.ts'
import { IconAction } from '../lib/IconAction.tsx'
import { ListTable } from '../lib/ListTable.tsx'
import { Modal } from '../lib/Modal.tsx'
import { notifyError, notifySuccess } from '../lib/notify.ts'
import { useTime } from '../lib/time.ts'
import { ShownOnce, TokenForm } from '../settings/SettingsPage.tsx'
import { PanelHeader } from '../shell/SectionLayout.tsx'
import { QueryState } from './common.tsx'

export function ServiceAccounts() {
  const { t } = useTranslation()
  const accounts = useQuery({ queryKey: keys.admin('service-accounts'), queryFn: api.admin.serviceAccounts })
  const [creating, setCreating] = useState(false)
  const [tokensOf, setTokensOf] = useState<AdminUser | null>(null)
  return (
    <Stack gap="lg">
      <PanelHeader
        title={t('admin.serviceAccounts')}
        description={t('admin.serviceAccountIntro')}
        actions={<Button onClick={() => setCreating(true)}>{t('admin.newServiceAccount')}</Button>}
      />
      <QueryState query={accounts} empty={t('admin.noServiceAccounts')} isEmpty={(list) => list.length === 0}>
        {(list) => (
          <ListTable beside>
            {list.map((account) => (
              <Table.Tr key={account.id}>
                <Table.Td>
                  <Group gap="sm" wrap="nowrap">
                    <Avatar size={30} radius="xl" color="grape" name={account.name} />
                    <Text fz="sm" fw={500}>
                      {account.name}
                    </Text>
                  </Group>
                </Table.Td>
                <Table.Td ta="right">
                  <Button
                    size="compact-sm"
                    variant="light"
                    leftSection={<KeyRound size={14} />}
                    onClick={() => setTokensOf(account)}
                  >
                    {t('admin.tokens')}
                  </Button>
                </Table.Td>
              </Table.Tr>
            ))}
          </ListTable>
        )}
      </QueryState>
      <Modal opened={creating} onClose={() => setCreating(false)} title={t('admin.newServiceAccount')}>
        {creating && <CreateAccount onClose={() => setCreating(false)} />}
      </Modal>
      <AccountTokens account={tokensOf} onClose={() => setTokensOf(null)} />
    </Stack>
  )
}

function CreateAccount({ onClose }: { onClose(): void }) {
  const { t } = useTranslation()
  const close = useWhileOpen(onClose)
  const client = useQueryClient()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    try {
      await api.admin.createServiceAccount(name.trim())
      void client.invalidateQueries({ queryKey: keys.admin('service-accounts') })
      close()
    } catch (error) {
      notifyError(error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={submit}>
      <Stack>
        <TextInput
          data-autofocus
          label={t('common.name')}
          value={name}
          required
          onChange={(e) => setName(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" loading={busy} disabled={!name.trim()}>
            {t('common.create')}
          </Button>
        </Group>
      </Stack>
    </form>
  )
}

function AccountTokens({ account, onClose }: { account: AdminUser | null; onClose(): void }) {
  const { t } = useTranslation()
  const time = useTime()
  const client = useQueryClient()
  const key = keys.admin('service-accounts', account?.id ?? '', 'tokens')
  const tokens = useQuery({
    queryKey: key,
    queryFn: () => api.admin.serviceTokens(account!.id),
    enabled: Boolean(account),
  })
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<{ of: string; token: string } | null>(null)
  const revoke = (token: ApiToken) =>
    modalsConfirm({
      title: t('settings.tokenRevoke'),
      message: t('settings.tokenRevokeConfirm', { name: token.name }),
      confirmLabel: t('settings.tokenRevoke'),
      danger: true,
      onConfirm: async () => {
        try {
          await api.admin.revokeServiceToken(account!.id, token.id)
          void client.invalidateQueries({ queryKey: key })
          notifySuccess(t('settings.tokenRevoked'))
        } catch (error) {
          notifyError(error)
        }
      },
    })
  return (
    <Modal
      opened={Boolean(account)}
      onClose={() => {
        setCreated(null)
        onClose()
      }}
      title={account ? `${account.name} · ${t('admin.tokens')}` : ''}
      size={620}
    >
      {account && (
        <Stack>
          {created?.of === account.id && (
            <ShownOnce label={t('settings.tokenOnce')} value={created.token} onDone={() => setCreated(null)} />
          )}
          <Group justify="flex-end">
            <Button size="xs" onClick={() => setCreating(true)}>
              {t('settings.newToken')}
            </Button>
          </Group>
          <QueryState query={tokens} empty={t('settings.noTokens')} isEmpty={(list) => list.length === 0}>
            {(list) => (
              <ListTable beside verticalSpacing="xs">
                {list.map((token) => (
                  <Table.Tr key={token.id}>
                    <Table.Td>
                      <Text fz="sm" fw={500}>
                        {token.name}
                      </Text>
                      <Text fz="xs" c="dimmed">
                        {t(`settings.scopes.${token.scope}`)} · {t('settings.expires')} {time.date(token.expiresAt)}
                      </Text>
                    </Table.Td>
                    <Table.Td ta="right">
                      <IconAction
                        icon={Trash2}
                        label={t('settings.tokenRevoke')}
                        of={token.name}
                        danger
                        onClick={() => revoke(token)}
                      />
                    </Table.Td>
                  </Table.Tr>
                ))}
              </ListTable>
            )}
          </QueryState>
          <TokenForm
            opened={creating}
            onClose={() => setCreating(false)}
            onCreate={(body) => api.admin.createServiceToken(account.id, body)}
            onCreated={(token) => {
              setCreated({ of: account.id, token: token.token })
              void client.invalidateQueries({ queryKey: key })
            }}
          />
        </Stack>
      )}
    </Modal>
  )
}
