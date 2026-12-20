import {
  Badge,
  Button,
  Checkbox,
  Group,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Text,
  TextInput,
} from '@mantine/core'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type CreatedWebhook, WEBHOOK_EVENTS, type Webhook, type WebhookEvent } from '@twigpage/schema/api'
import { History, KeyRound, Pencil, Send, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { isStale } from '../api/errors.ts'
import { keys, queries } from '../api/queries.ts'
import { ChangedMeanwhile } from '../lib/ChangedMeanwhile.tsx'
import { modalsConfirm } from '../lib/confirm.tsx'
import { IconAction } from '../lib/IconAction.tsx'
import { ListTable } from '../lib/ListTable.tsx'
import { notifyNotSaved } from '../lib/LostText.tsx'
import { Modal } from '../lib/Modal.tsx'
import { notifyError, notifySuccess } from '../lib/notify.ts'
import { changeFrom, sameValue } from '../lib/rebase.ts'
import { useTime } from '../lib/time.ts'
import { useFormDraft } from '../lib/useFormDraft.ts'
import { ShownOnce } from '../settings/SettingsPage.tsx'
import { PanelHeader } from '../shell/SectionLayout.tsx'
import { QueryState } from './common.tsx'

export function Webhooks() {
  const { t } = useTranslation()
  const client = useQueryClient()
  const time = useTime()
  const hooks = useQuery({ queryKey: keys.webhooks(), queryFn: api.webhooks.list })
  const me = useQuery(queries.me()).data
  const [editing, setEditing] = useState<Webhook | 'new' | null>(null)
  const [deliveries, setDeliveries] = useState<Webhook | null>(null)
  const [created, setCreated] = useState<CreatedWebhook | null>(null)

  const remove = (hook: Webhook) =>
    modalsConfirm({
      title: t('admin.deleteWebhook'),
      message: t('admin.deleteWebhookConfirm', { name: hook.name }),
      confirmLabel: t('common.delete'),
      danger: true,
      onConfirm: async () => {
        try {
          await api.webhooks.remove(hook.id)
          void client.invalidateQueries({ queryKey: keys.webhooks() })
        } catch (error) {
          notifyError(error)
        }
      },
    })

  const sendTest = async (hook: Webhook) => {
    try {
      const result = await api.webhooks.test(hook.id)
      if (result.ok) notifySuccess(t('admin.webhookTestOk', { status: result.responseStatus, ms: result.durationMs }))
      else notifyError(new Error(t('admin.webhookTestFailed', { reason: result.error ?? result.responseStatus ?? '' })))
    } catch (error) {
      notifyError(error)
    }
  }

  const newSecret = (hook: Webhook) =>
    modalsConfirm({
      title: t('admin.webhookNewSecret'),
      message: t('admin.webhookNewSecretHint'),
      confirmLabel: t('admin.webhookNewSecret'),
      danger: true,
      onConfirm: async () => {
        try {
          setCreated(await api.webhooks.newSecret(hook.id))
        } catch (error) {
          notifyError(error)
        }
      },
    })

  return (
    <Stack gap="lg">
      <PanelHeader
        title={t('admin.webhooks')}
        description={t('admin.webhooksIntro')}
        actions={<Button onClick={() => setEditing('new')}>{t('admin.newWebhook')}</Button>}
      />
      {created && (
        <ShownOnce label={t('admin.webhookSecretOnce')} value={created.secret} onDone={() => setCreated(null)} />
      )}
      <QueryState query={hooks} empty={t('admin.noWebhooks')} isEmpty={(list) => list.length === 0}>
        {(list) => (
          <ListTable>
            {list.map((hook) => (
              <Table.Tr key={hook.id}>
                <Table.Td>
                  <Group gap="xs">
                    <Text fz="sm" fw={500}>
                      {hook.name}
                    </Text>
                    {!hook.enabled && (
                      <Badge size="xs" color="gray" variant="light" tt="none">
                        {t('common.disabled')}
                      </Badge>
                    )}
                  </Group>
                  <Text fz="xs" c="dimmed" ff="monospace" lineClamp={2}>
                    {hook.url}
                  </Text>
                  {hook.owner && hook.owner.id !== me?.user.id && (
                    <Text fz="xs" c="dimmed">
                      {t('admin.webhookOwner', { name: hook.owner.name })}
                    </Text>
                  )}
                  {hook.lastSuccessAt && (
                    <Text fz="xs" c="dimmed">
                      {t('admin.webhookLastSuccess')}: {time.relative(hook.lastSuccessAt)}
                    </Text>
                  )}
                  {hook.lastError && (
                    <Text fz="xs" c="red" lineClamp={3}>
                      {t('admin.webhookLastError')}: {hook.lastError}
                      {hook.lastErrorAt ? ` (${time.relative(hook.lastErrorAt)})` : ''}
                    </Text>
                  )}
                </Table.Td>
                <Table.Td ta="right">
                  <Group gap={4} justify="flex-end" wrap="nowrap">
                    <IconAction
                      icon={Send}
                      label={t('admin.webhookTest')}
                      of={hook.name}
                      onClick={() => void sendTest(hook)}
                    />
                    {hook.owner?.id === me?.user.id && (
                      <IconAction
                        icon={KeyRound}
                        label={t('admin.webhookNewSecret')}
                        of={hook.name}
                        onClick={() => newSecret(hook)}
                      />
                    )}
                    <IconAction
                      icon={History}
                      label={t('admin.webhookDeliveries')}
                      of={hook.name}
                      onClick={() => setDeliveries(hook)}
                    />
                    <IconAction
                      icon={Pencil}
                      label={t('common.edit')}
                      of={hook.name}
                      onClick={() => setEditing(hook)}
                    />
                    <IconAction
                      icon={Trash2}
                      label={t('common.delete')}
                      of={hook.name}
                      danger
                      onClick={() => remove(hook)}
                    />
                  </Group>
                </Table.Td>
              </Table.Tr>
            ))}
          </ListTable>
        )}
      </QueryState>
      <Modal
        opened={editing !== null}
        onClose={() => setEditing(null)}
        title={editing === 'new' ? t('admin.newWebhook') : t('admin.editWebhook')}
        size={560}
      >
        {editing !== null && (
          <WebhookForm
            hook={editing === 'new' ? null : editing}
            own={editing === 'new' || editing.owner?.id === me?.user.id}
            onCreated={setCreated}
            onKeep={setEditing}
            onDone={() => setEditing(null)}
          />
        )}
      </Modal>
      <Modal
        opened={Boolean(deliveries)}
        onClose={() => setDeliveries(null)}
        title={t('admin.webhookDeliveries')}
        size={620}
      >
        {deliveries && <Deliveries hook={deliveries} />}
      </Modal>
    </Stack>
  )
}

const webhookFields = (hook: Webhook | null) => ({
  name: hook?.name ?? '',
  url: hook?.url ?? 'https://',
  events: hook?.events ?? (['page.created', 'page.updated'] as WebhookEvent[]),
  scopeId: hook?.scopeId ?? null,
  enabled: hook?.enabled ?? true,
})

function WebhookForm({
  hook,
  own,
  onCreated,
  onKeep,
  onDone,
}: {
  hook: Webhook | null
  /** Only the owner decides where a webhook sends what. Administrators can rename others and switch them off. */
  own: boolean
  /** Also after the dialog has been closed: the secret of a new webhook is shown only once. */
  onCreated(hook: CreatedWebhook): void
  /** The dialog goes on with this state of the webhook, because there are changes that are not saved. */
  onKeep(hook: Webhook): void
  onDone(): void
}) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const { base, form, overtaken, set, saved, overtake, open } = useFormDraft(() => webhookFields(hook))
  const { name, url, events, scopeId, enabled } = form
  const spaces = useQuery(queries.spaces()).data ?? []
  const [busy, setBusy] = useState(false)
  const reload = async () => {
    const hooks = await api.webhooks.list().catch(() => [])
    return hooks.find((h) => h.id === hook?.id)
  }
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    const body = { ...form, name: name.trim(), url: url.trim() }
    try {
      let result: Webhook
      if (hook) result = await api.webhooks.update(hook.id, changeFrom(base, body))
      else {
        const created = await api.webhooks.create(body)
        onCreated(created)
        result = created
      }
      void client.invalidateQueries({ queryKey: keys.webhooks() })
      const complete = saved(form, webhookFields(result))
      notifySuccess(t(complete ? 'admin.updated' : 'common.savedNotAll'))
      if (!open.current) return
      if (complete) onDone()
      else onKeep(result)
    } catch (error) {
      const now = isStale(error) && (await reload())
      if (!open.current) return notifyNotSaved(body.name, error)
      if (!now) return notifyError(error)
      overtake(webhookFields(now))
      onKeep(now)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={submit} data-testid="webhook-form">
      <Stack>
        {overtaken && <ChangedMeanwhile own={!sameValue(base, form)} />}
        <TextInput
          data-autofocus
          label={t('common.name')}
          value={name}
          required
          onChange={(e) => set({ name: e.currentTarget.value })}
        />
        <TextInput
          label={t('admin.webhookUrl')}
          type={own ? 'url' : 'text'}
          value={url}
          required
          disabled={!own}
          description={own ? undefined : t('admin.webhookOwnerOnly')}
          onChange={(e) => set({ url: e.currentTarget.value })}
        />
        <Checkbox.Group
          label={t('admin.webhookEvents')}
          readOnly={!own}
          value={events}
          onChange={(v) => set({ events: v as WebhookEvent[] })}
        >
          <SimpleGrid cols={{ base: 1, xs: 2 }} verticalSpacing={8} mt={6}>
            {WEBHOOK_EVENTS.map((e) => (
              <Checkbox
                key={e}
                value={e}
                disabled={!own}
                label={t(`admin.webhookEventNames.${e}`)}
                description={<code>{e}</code>}
              />
            ))}
          </SimpleGrid>
        </Checkbox.Group>
        <Select
          label={t('admin.webhookScope')}
          value={scopeId ?? ''}
          disabled={!own}
          allowDeselect={false}
          onChange={(value) => set({ scopeId: value || null })}
          data={[
            { value: '', label: t('admin.webhookScopeAll') },
            ...spaces.map((space) => ({ value: space.id, label: space.name })),
            // A page as scope can only be set through the API; it is kept and shown by its id.
            ...(scopeId && !spaces.some((space) => space.id === scopeId) ? [{ value: scopeId, label: scopeId }] : []),
          ]}
        />
        <Switch
          label={t('common.enabled')}
          checked={enabled}
          onChange={(e) => set({ enabled: e.currentTarget.checked })}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onDone}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" loading={busy} disabled={!name.trim() || events.length === 0}>
            {t('common.save')}
          </Button>
        </Group>
      </Stack>
    </form>
  )
}

function Deliveries({ hook }: { hook: Webhook }) {
  const { t } = useTranslation()
  const time = useTime()
  const list = useQuery({
    queryKey: [...keys.webhooks(), hook.id, 'deliveries'],
    queryFn: () => api.webhooks.deliveries(hook.id),
  })
  return (
    <QueryState query={list} empty={t('admin.noDeliveries')} isEmpty={(d) => d.items.length === 0}>
      {(data) => (
        <Table verticalSpacing="xs">
          <Table.Tbody>
            {data.items.map((d) => (
              <Table.Tr key={d.id}>
                <Table.Td>
                  <code>{d.event}</code>
                </Table.Td>
                <Table.Td>
                  <Badge
                    size="sm"
                    variant="light"
                    tt="none"
                    color={d.status === 'delivered' ? 'teal' : d.status === 'failed' ? 'red' : 'gray'}
                  >
                    {t(`admin.deliveryStatus.${d.status}`)}
                  </Badge>
                </Table.Td>
                <Table.Td>
                  <Text fz="xs" c="dimmed">
                    {d.responseStatus ?? ''} {d.error ?? ''}
                  </Text>
                </Table.Td>
                <Table.Td>
                  <Text fz="xs" c="dimmed">
                    {t('admin.attempts')}: {d.attempts}
                  </Text>
                </Table.Td>
                <Table.Td>
                  <Text fz="xs" c="dimmed">
                    {time.relative(d.createdAt)}
                  </Text>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </QueryState>
  )
}
