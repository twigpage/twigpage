import {
  Alert,
  Anchor,
  Avatar,
  Button,
  Checkbox,
  Group,
  SegmentedControl,
  Select,
  Skeleton,
  Stack,
  Table,
  Text,
  TextInput,
  useMantineColorScheme,
} from '@mantine/core'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  type ApiToken,
  type CreatedToken,
  type Me,
  NotificationKind,
  type TokenScope,
  type UserSettings,
} from '@twigpage/schema/api'
import { Bell, Check, Copy, Info, KeyRound, Palette, Trash2, User } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useParams } from 'react-router'
import { api } from '../api/client.ts'
import { keys, queries } from '../api/queries.ts'
import { useCurrentUser } from '../app/current-user.ts'
import { NotFoundPage } from '../app/StatusPages.tsx'
import { browserLanguage, setLanguage } from '../i18n/index.ts'
import { NOTICES_PATH } from '../lib/about.ts'
import { copyText } from '../lib/clipboard.ts'
import { modalsConfirm } from '../lib/confirm.tsx'
import { useWhileOpen } from '../lib/gone.ts'
import { IconAction } from '../lib/IconAction.tsx'
import { ListTable } from '../lib/ListTable.tsx'
import { Modal } from '../lib/Modal.tsx'
import { notifyError, notifySuccess } from '../lib/notify.ts'
import { useTime } from '../lib/time.ts'
import { PanelHeader, SectionLayout } from '../shell/SectionLayout.tsx'

const SECTIONS = [
  { path: 'profile', key: 'settings.profile', icon: User },
  { path: 'preferences', key: 'settings.preferences', icon: Palette },
  { path: 'notifications', key: 'settings.notifications', icon: Bell },
  { path: 'tokens', key: 'settings.tokens', icon: KeyRound },
  { path: 'about', key: 'about.title', icon: Info },
] as const

export default function SettingsPage() {
  const { t } = useTranslation()
  const params = useParams()
  const section = params['*'] ?? ''
  useEffect(() => {
    document.title = t('settings.title')
  }, [t])
  if (!section) return <Navigate to="/settings/profile" replace />
  const current = SECTIONS.find((s) => s.path === section)
  if (!current) return <NotFoundPage />
  return (
    <SectionLayout
      title={t('settings.title')}
      base="/settings"
      current={t(current.key)}
      sections={SECTIONS.map((s) => ({ path: s.path, label: t(s.key), icon: s.icon }))}
    >
      {section === 'profile' && <Profile />}
      {section === 'preferences' && <Preferences />}
      {section === 'notifications' && <NotificationSettings />}
      {section === 'tokens' && <Tokens />}
      {section === 'about' && <About />}
    </SectionLayout>
  )
}

/** Saves settings optimistically; the current person is cached under `me`. */
function useSaveSettings() {
  const client = useQueryClient()
  const { t } = useTranslation()
  return useMutation({
    mutationFn: (settings: Partial<UserSettings>) => api.updateMe(settings),
    onMutate: async (settings) => {
      await client.cancelQueries({ queryKey: keys.me() })
      const before = client.getQueryData<Me>(keys.me())
      client.setQueryData<Me>(keys.me(), (me) => (me ? { ...me, settings: { ...me.settings, ...settings } } : me))
      return { before }
    },
    onError: (error, _settings, context) => {
      client.setQueryData(keys.me(), context?.before)
      notifyError(error)
    },
    onSuccess: (me) => {
      client.setQueryData(keys.me(), me)
      notifySuccess(t('settings.saved'))
    },
  })
}

/** The licence asks that everybody who uses the app can get its source code. */
function About() {
  const { t } = useTranslation()
  const instance = useQuery(queries.instance()).data
  return (
    <Stack gap="lg">
      <PanelHeader title={t('about.title')} description={t('about.licence')} />
      {instance && (
        <Stack gap={6} fz="sm">
          <Text fz="sm" data-testid="about-version">
            {t('auth.version', { version: instance.version })}
          </Text>
          <Anchor href={instance.sourceUrl} target="_blank" rel="noreferrer" fz="sm" data-testid="about-source">
            {t('about.source')}
          </Anchor>
          <Anchor href={NOTICES_PATH} target="_blank" fz="sm">
            {t('about.notices')}
          </Anchor>
        </Stack>
      )}
    </Stack>
  )
}

function Profile() {
  const { t } = useTranslation()
  const me = useCurrentUser()
  return (
    <Stack gap="lg">
      <PanelHeader title={t('settings.profile')} description={t('settings.profileHint')} />
      <Group gap="md">
        <Avatar src={me.user.avatarUrl} size={56} radius="xl" name={me.user.name} color="initials" />
        <div>
          <Text fw={600}>{me.user.name}</Text>
          <Text c="dimmed" fz="sm">
            {me.email ?? ''}
          </Text>
        </div>
      </Group>
    </Stack>
  )
}

function Preferences() {
  const { t } = useTranslation()
  const me = useCurrentUser()
  const instance = useQuery(queries.instance()).data
  const save = useSaveSettings()
  const { setColorScheme } = useMantineColorScheme()
  return (
    <Stack gap="xl">
      <PanelHeader title={t('settings.preferences')} />
      <Select
        label={t('settings.language')}
        maw={320}
        value={me.settings.locale ?? 'auto'}
        allowDeselect={false}
        data-testid="language-select"
        data={[
          { value: 'auto', label: t('settings.languageAuto') },
          { value: 'en', label: 'English' },
          { value: 'de', label: 'Deutsch' },
        ]}
        onChange={(value) => {
          const locale = value === 'en' || value === 'de' ? value : null
          save.mutate({ locale })
          void setLanguage(locale ?? browserLanguage() ?? instance?.defaultLocale ?? 'en')
        }}
      />
      <div>
        <Text fz="sm" fw={500} mb={6}>
          {t('settings.theme')}
        </Text>
        <SegmentedControl
          value={me.settings.theme}
          data-testid="theme-control"
          onChange={(value) => {
            const theme = value as UserSettings['theme']
            setColorScheme(theme === 'system' ? 'auto' : theme)
            save.mutate({ theme })
          }}
          data={(['system', 'light', 'dark'] as const).map((value) => ({
            value,
            label: t(`settings.themes.${value}`),
          }))}
        />
      </div>
    </Stack>
  )
}

function NotificationSettings() {
  const { t } = useTranslation()
  const me = useCurrentUser()
  const save = useSaveSettings()
  const chosen = new Set(me.settings.email)
  return (
    <Stack gap="lg">
      <PanelHeader title={t('settings.notifications')} description={t('settings.emailHint')} />
      <Text fz="sm" fw={500}>
        {t('settings.emailNotifications')}
      </Text>
      <Stack gap="sm">
        {NotificationKind.options.map((kind) => (
          <Checkbox
            key={kind}
            label={t(`settings.kinds.${kind}`)}
            checked={chosen.has(kind)}
            onChange={(e) => {
              const next = new Set(chosen)
              if (e.currentTarget.checked) next.add(kind)
              else next.delete(kind)
              save.mutate({ email: NotificationKind.options.filter((k) => next.has(k)) })
            }}
          />
        ))}
      </Stack>
    </Stack>
  )
}

const EXPIRY_DAYS = ['30', '90', '365', '730'] as const

function Tokens() {
  const { t } = useTranslation()
  const client = useQueryClient()
  const time = useTime()
  const tokens = useQuery({ queryKey: keys.tokens(), queryFn: api.tokens })
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<CreatedToken | null>(null)

  const revoke = (token: ApiToken) =>
    modalsConfirm({
      title: t('settings.tokenRevoke'),
      message: t('settings.tokenRevokeConfirm', { name: token.name }),
      confirmLabel: t('settings.tokenRevoke'),
      danger: true,
      onConfirm: async () => {
        try {
          await api.revokeToken(token.id)
          client.setQueryData<ApiToken[]>(keys.tokens(), (list) => list?.filter((x) => x.id !== token.id))
          notifySuccess(t('settings.tokenRevoked'))
        } catch (error) {
          notifyError(error)
        }
      },
    })

  return (
    <Stack gap="lg">
      <PanelHeader
        title={t('settings.tokens')}
        description={t('settings.tokensIntro')}
        actions={
          <Button onClick={() => setCreating(true)} data-testid="new-token">
            {t('settings.newToken')}
          </Button>
        }
      />
      {created && <ShownOnce label={t('settings.tokenOnce')} value={created.token} onDone={() => setCreated(null)} />}
      {tokens.isPending ? (
        <Skeleton h={120} />
      ) : tokens.isError ? (
        <Text c="red">{t('errors.generic')}</Text>
      ) : tokens.data.length === 0 ? (
        <Text c="dimmed" fz="sm">
          {t('settings.noTokens')}
        </Text>
      ) : (
        <ListTable
          beside
          head={[
            t('settings.tokenName'),
            t('settings.tokenScope'),
            t('settings.lastUsed'),
            t('settings.expires'),
            null,
          ]}
        >
          {tokens.data.map((token) => (
            <Table.Tr key={token.id} data-testid="token-row">
              <Table.Td>
                <Text fz="sm" fw={500}>
                  {token.name}
                </Text>
                <Text fz="xs" c="dimmed" ff="monospace">
                  {token.prefix}…
                </Text>
              </Table.Td>
              <Table.Td>{t(`settings.scopes.${token.scope}`)}</Table.Td>
              <Table.Td data-label={t('settings.lastUsed')}>
                {token.lastUsedAt ? time.relative(token.lastUsedAt) : t('common.never')}
              </Table.Td>
              <Table.Td data-label={t('settings.expires')}>{time.date(token.expiresAt)}</Table.Td>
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
      <TokenForm
        opened={creating}
        onClose={() => setCreating(false)}
        onCreate={(body) => api.createToken(body)}
        onCreated={(token) => {
          setCreated(token)
          client.setQueryData<ApiToken[]>(keys.tokens(), (list) => [token, ...(list ?? [])])
        }}
      />
    </Stack>
  )
}

interface TokenFormProps {
  onClose(): void
  onCreate(body: { name: string; scope: TokenScope; expiresInDays: number }): Promise<CreatedToken>
  /** Also if the dialog has been closed before the answer came: the token is shown only once. */
  onCreated(token: CreatedToken): void
}

/** Form for a new token, shared with service accounts. */
export function TokenForm({ opened, ...props }: TokenFormProps & { opened: boolean }) {
  const { t } = useTranslation()
  return (
    <Modal opened={opened} onClose={props.onClose} title={t('settings.newToken')}>
      {opened && <TokenFields {...props} />}
    </Modal>
  )
}

function TokenFields({ onClose, onCreate, onCreated }: TokenFormProps) {
  const { t } = useTranslation()
  const close = useWhileOpen(onClose)
  const [name, setName] = useState('')
  const [scope, setScope] = useState<TokenScope>('read')
  const [days, setDays] = useState('90')
  const [busy, setBusy] = useState(false)
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    try {
      const token = await onCreate({ name: name.trim(), scope, expiresInDays: Number(days) })
      onCreated(token)
      notifySuccess(t('settings.tokenCreated'))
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
          label={t('settings.tokenName')}
          placeholder={t('settings.tokenNamePlaceholder')}
          value={name}
          maxLength={100}
          required
          onChange={(e) => setName(e.currentTarget.value)}
          data-testid="token-name"
        />
        <div>
          <Text fz="sm" fw={500} mb={6}>
            {t('settings.tokenScope')}
          </Text>
          <SegmentedControl
            value={scope}
            onChange={(v) => setScope(v as TokenScope)}
            data={(['read', 'write'] as const).map((value) => ({ value, label: t(`settings.scopes.${value}`) }))}
          />
        </div>
        <Select
          label={t('settings.tokenExpiry')}
          value={days}
          allowDeselect={false}
          onChange={(v) => v && setDays(v)}
          data={EXPIRY_DAYS.map((d) => ({ value: d, label: t('verification.days', { count: Number(d) }) }))}
        />
        <Group justify="flex-end" mt="sm">
          <Button variant="default" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" loading={busy} disabled={!name.trim()} data-testid="create-token">
            {t('common.create')}
          </Button>
        </Group>
      </Stack>
    </form>
  )
}

/** A secret that is shown once, with a copy button. */
export function ShownOnce({ label, value, onDone }: { label: string; value: string; onDone(): void }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  return (
    <Alert
      color="teal"
      variant="light"
      title={label}
      withCloseButton
      onClose={onDone}
      closeButtonLabel={t('common.close')}
    >
      <Group gap="xs" wrap="nowrap" mt={4}>
        <code className="tp-secret" data-testid="secret-value">
          {value}
        </code>
        <Button
          size="xs"
          variant="light"
          leftSection={copied ? <Check size={14} /> : <Copy size={14} />}
          onClick={() =>
            copyText(value).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            }, notifyError)
          }
        >
          {copied ? t('common.copied') : t('common.copy')}
        </Button>
      </Group>
    </Alert>
  )
}
