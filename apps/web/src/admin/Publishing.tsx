import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Checkbox,
  Code,
  ColorInput,
  Group,
  List,
  Menu,
  NumberInput,
  PasswordInput,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { HostKey, PublishRun, PublishSite, PublishTarget, PublishTestResult } from '@twigpage/schema/api'
import {
  ChevronDown,
  Copy,
  ExternalLink,
  History,
  KeyRound,
  Pencil,
  PlugZap,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { isStale } from '../api/errors.ts'
import { keys } from '../api/queries.ts'
import { ChangedMeanwhile } from '../lib/ChangedMeanwhile.tsx'
import { copyText } from '../lib/clipboard.ts'
import { modalsConfirm } from '../lib/confirm.tsx'
import { useWhileOpen } from '../lib/gone.ts'
import { IconAction } from '../lib/IconAction.tsx'
import { ListTable } from '../lib/ListTable.tsx'
import { notifyNotSaved } from '../lib/LostText.tsx'
import { Modal } from '../lib/Modal.tsx'
import { notifyError, notifySuccess } from '../lib/notify.ts'
import { changeFrom, sameValue } from '../lib/rebase.ts'
import { useTime } from '../lib/time.ts'
import { useDebounced } from '../lib/useDebounced.ts'
import { useEnter } from '../lib/useEnter.ts'
import { useFormDraft } from '../lib/useFormDraft.ts'
import { PanelHeader } from '../shell/SectionLayout.tsx'
import { QueryState } from './common.tsx'
import { SitePicture } from './SitePicture.tsx'

export const runColor = (status: PublishRun['status']) =>
  status === 'succeeded' ? 'teal' : status === 'failed' ? 'red' : status === 'running' ? 'blue' : 'gray'

const runsKey = (siteId: string) => [...keys.publishing(), siteId, 'runs'] as const

/** Where a site goes, in one line. */
function targetLabel(target: PublishTarget): string {
  return target.kind === 'folder'
    ? target.path
    : `${target.username}@${target.host}${target.port === 22 ? '' : `:${target.port}`}:${target.path}`
}

const labels = (places: readonly { target: PublishTarget }[]): string =>
  places.map(({ target }) => targetLabel(target)).join(', ')

export function Publishing() {
  const { t } = useTranslation()
  const client = useQueryClient()
  const sites = useQuery({
    queryKey: keys.publishing(),
    queryFn: api.publishing.sites,
    // While a run waits or runs, the list looks again now and then, so that its outcome shows.
    refetchInterval: (query) =>
      query.state.data?.some((site) => site.lastRun?.status === 'queued' || site.lastRun?.status === 'running')
        ? 3000
        : false,
  })
  const [editing, setEditing] = useState<PublishSite | 'new' | null>(null)
  const [runsOf, setRunsOf] = useState<PublishSite | null>(null)
  const [deleting, setDeleting] = useState<PublishSite | null>(null)
  const publish = (site: PublishSite, full: boolean) =>
    api.publishing.run(site.id, full).then(() => {
      notifySuccess(t(full ? 'admin.publish.fullQueued' : 'admin.publish.queued'))
      void client.invalidateQueries({ queryKey: keys.publishing() })
    }, notifyError)
  return (
    <Stack gap="lg">
      <PanelHeader
        title={t('admin.publishing')}
        description={t('admin.publish.intro')}
        actions={
          <Button onClick={() => setEditing('new')} data-testid="new-site">
            {t('admin.newSite')}
          </Button>
        }
      />
      <QueryState query={sites} empty={t('admin.noSites')} isEmpty={(list) => list.length === 0}>
        {(list) => (
          <ListTable data-testid="site-list">
            {list.map((site) => (
              <Table.Tr key={site.id} data-testid={`site-${site.name}`}>
                <Table.Td>
                  <Group gap="xs">
                    <Text fz="sm" fw={500}>
                      {site.name}
                    </Text>
                    {!site.enabled && (
                      <Badge size="xs" color="gray" variant="light" tt="none">
                        {t('common.disabled')}
                      </Badge>
                    )}
                    <SiteStatus run={site.lastRun} />
                  </Group>
                  <Text fz="xs" c="dimmed">
                    {site.root.title || t('admin.publish.hiddenRoot')} → {site.baseUrl}
                  </Text>
                  <Text fz="xs" c="dimmed">
                    {t(`admin.targetKinds.${site.target.kind}`)}: {targetLabel(site.target)}
                  </Text>
                  {site.lastRun?.status === 'failed' && site.lastRun.error && (
                    <Text fz="xs" c="dimmed" lineClamp={1} title={site.lastRun.error} data-testid="site-error">
                      {site.lastRun.error}
                    </Text>
                  )}
                  <OldTargets site={site} />
                </Table.Td>
                <Table.Td ta="right">
                  <Group gap={4} justify="flex-end" wrap="nowrap">
                    <Group gap={0} wrap="nowrap">
                      <Button
                        size="compact-sm"
                        variant="light"
                        leftSection={<Rocket size={14} />}
                        onClick={() => void publish(site, false)}
                        style={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }}
                        data-testid="publish-now"
                      >
                        {t('admin.publishNow')}
                      </Button>
                      <Menu position="bottom-end" withinPortal>
                        <Menu.Target>
                          <ActionIcon
                            variant="light"
                            size={26}
                            aria-label={t('admin.publish.more')}
                            style={{ borderTopLeftRadius: 0, borderBottomLeftRadius: 0 }}
                          >
                            <ChevronDown size={14} />
                          </ActionIcon>
                        </Menu.Target>
                        <Menu.Dropdown>
                          <Menu.Item
                            leftSection={<RefreshCw size={14} />}
                            onClick={() =>
                              modalsConfirm({
                                title: t('admin.publish.fullRebuild'),
                                message: t('admin.publish.fullRebuildHint'),
                                confirmLabel: t('admin.publish.fullRebuild'),
                                onConfirm: () => publish(site, true),
                              })
                            }
                          >
                            {t('admin.publish.fullRebuild')}
                          </Menu.Item>
                        </Menu.Dropdown>
                      </Menu>
                    </Group>
                    <IconAction
                      icon={History}
                      label={t('admin.runs')}
                      of={site.name}
                      onClick={() => setRunsOf(site)}
                      data-testid="site-runs"
                    />
                    <IconAction
                      icon={Pencil}
                      label={t('common.edit')}
                      of={site.name}
                      onClick={() => setEditing(site)}
                    />
                    <IconAction
                      icon={Trash2}
                      label={t('common.delete')}
                      of={site.name}
                      danger
                      onClick={() => setDeleting(site)}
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
        title={editing === 'new' ? t('admin.newSite') : t('admin.publish.editSite')}
        size={720}
      >
        {editing !== null && (
          <SiteForm site={editing === 'new' ? null : editing} onKeep={setEditing} onDone={() => setEditing(null)} />
        )}
      </Modal>
      <Modal
        opened={Boolean(runsOf)}
        onClose={() => setRunsOf(null)}
        title={runsOf ? `${runsOf.name} · ${t('admin.runs')}` : ''}
        size={720}
      >
        {runsOf && <Runs site={runsOf} />}
      </Modal>
      <Modal opened={Boolean(deleting)} onClose={() => setDeleting(null)} title={t('admin.publish.deleteTitle')}>
        {deleting && <DeleteSite site={deleting} onDone={() => setDeleting(null)} />}
      </Modal>
    </Stack>
  )
}

/** How the latest run of a site went, so that a failing site stands out in the list. */
function SiteStatus({ run }: { run: PublishRun | null }) {
  const { t } = useTranslation()
  const time = useTime()
  const text = !run
    ? t('admin.publish.status.none')
    : run.status === 'succeeded'
      ? t('admin.publish.status.succeeded', { when: time.relative(run.finishedAt ?? run.startedAt ?? Date.now()) })
      : t(`admin.publish.status.${run.status}`)
  return (
    <Badge size="xs" variant="light" tt="none" color={run ? runColor(run.status) : 'gray'} data-testid="site-status">
      {text}
    </Badge>
  )
}

/** Earlier targets where files of the site still lie, with the way out when they can never be removed. */
function OldTargets({ site }: { site: PublishSite }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  if (site.oldTargets.length === 0) return null
  const failed = site.oldTargets.some((old) => old.error)
  const leave = () =>
    modalsConfirm({
      title: t('admin.publish.leaveFiles'),
      message: t('admin.publish.leaveFilesHint', { targets: labels(site.oldTargets) }),
      confirmLabel: t('admin.publish.leaveFiles'),
      danger: true,
      onConfirm: () =>
        api.publishing.update(site.id, { removeOldFiles: false }).then(() => {
          notifySuccess(t('admin.updated'))
          void client.invalidateQueries({ queryKey: keys.publishing() })
        }, notifyError),
    })
  return (
    <Alert color={failed ? 'red' : 'gray'} variant="light" p="xs" mt={6} data-testid="old-targets">
      <Stack gap={4} align="flex-start">
        {site.oldTargets.map((old) => (
          <Text key={old.since} fz="xs">
            {t(old.error ? 'admin.publish.oldFilesFailed' : 'admin.publish.oldFiles', {
              target: targetLabel(old.target),
              error: old.error,
            })}
          </Text>
        ))}
        <Button size="compact-xs" variant="subtle" color="red" onClick={leave} data-testid="leave-old-files">
          {t('admin.publish.leaveFiles')}
        </Button>
      </Stack>
    </Alert>
  )
}

function DeleteSite({ site, onDone }: { site: PublishSite; onDone(): void }) {
  const { t } = useTranslation()
  const close = useWhileOpen(onDone)
  const client = useQueryClient()
  const [removeFiles, setRemoveFiles] = useState(false)
  const [busy, setBusy] = useState(false)
  const remove = async () => {
    setBusy(true)
    try {
      await api.publishing.remove(site.id, removeFiles)
      await client.invalidateQueries({ queryKey: keys.publishing() })
      notifySuccess(t(removeFiles ? 'admin.publish.deletedWithFiles' : 'admin.publish.deleted'))
      close()
    } catch (error) {
      notifyError(error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Stack>
      <Text fz="sm">{t('admin.publish.deleteText', { name: site.name })}</Text>
      <Checkbox
        checked={removeFiles}
        onChange={(e) => setRemoveFiles(e.currentTarget.checked)}
        label={t('admin.publish.removeFiles')}
        description={t('admin.publish.removeFilesHint', { target: labels([site, ...site.oldTargets]) })}
        data-testid="remove-files"
      />
      <Group justify="flex-end">
        <Button variant="default" onClick={onDone}>
          {t('common.cancel')}
        </Button>
        <Button color="red" loading={busy} onClick={() => void remove()} data-testid="delete-site">
          {t('common.delete')}
        </Button>
      </Group>
    </Stack>
  )
}

/** Searchable page choice for the root page of a site. */
function RootPagePicker({
  value,
  current,
  label,
  onChange,
}: {
  value: string | null
  current: { value: string; label: string } | null
  label: string
  onChange(id: string | null): void
}) {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const q = useDebounced(search.trim(), 200)
  const hits = useQuery({
    queryKey: [...keys.searchAll(), 'titles', q, 15],
    queryFn: ({ signal }) => api.searchTitles(q, 15, signal),
    enabled: q.length > 0,
  })
  const [picked, setChosen] = useState<{ value: string; label: string } | null>(null)
  // Nobody has picked `current` here: it is what the server has, also after somebody else has changed it.
  const chosen = [picked, current].find((option) => option && option.value === value) ?? null
  const [opened, setOpened] = useState(false)
  const found = (hits.data ?? [])
    .filter((h) => h.id !== chosen?.value)
    .map((h) => ({ value: h.id, label: h.title || t('common.untitled') }))
  const typed = search.trim()
  // Enter takes the first page that fits what is typed. It must not send the form with the page chosen before.
  const enter = useEnter(typed, q === typed && !hits.isPending, () => {
    if (!found[0]) return
    setChosen(found[0])
    onChange(found[0].value)
    setSearch(found[0].label)
    setOpened(false)
  })
  const [marked, setMarked] = useState(false)
  return (
    <Select
      label={label}
      description={t('admin.publish.rootHint')}
      placeholder={t('admin.publish.rootPlaceholder')}
      searchable
      required
      value={value}
      data={[...(chosen ? [chosen] : []), ...found]}
      searchValue={search}
      onSearchChange={(next) => {
        setSearch(next)
        setMarked(false)
      }}
      dropdownOpened={opened}
      onDropdownOpen={() => setOpened(true)}
      onDropdownClose={() => setOpened(false)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') setMarked(true)
        if (e.key !== 'Enter' || marked || !typed || typed === chosen?.label || e.nativeEvent.isComposing) return
        e.preventDefault()
        enter.press()
      }}
      filter={({ options }) => options}
      nothingFoundMessage={q ? t('admin.publish.noPages') : undefined}
      onChange={(id, option) => {
        setChosen(option ?? null)
        onChange(id)
      }}
      data-testid="site-root"
    />
  )
}

const emptySftp: Extract<PublishTarget, { kind: 'sftp' }> = {
  kind: 'sftp',
  host: '',
  port: 22,
  username: '',
  path: '',
  hostKeyFingerprint: '',
}

/** The settings of a site as the form shows them; without a site, what a new one starts with. */
const siteFields = (site: PublishSite | null) => ({
  name: site?.name ?? '',
  rootPageId: site?.root.id ?? null,
  baseUrl: site?.baseUrl ?? 'https://docs.example.com',
  language: site?.language ?? 'en',
  filePattern: site?.filePattern ?? '{title}-{sourceId}.html',
  linkPattern: site?.linkPattern ?? '{title}-{sourceId}',
  noIndex: site?.noIndex ?? true,
  enabled: site?.enabled ?? true,
  accentColor: site?.accentColor ?? '',
  footerMarkdown: site?.footerMarkdown ?? '',
  logoFileId: site?.logoFileId ?? null,
  faviconFileId: site?.faviconFileId ?? null,
  target: site?.target ?? ({ kind: 'folder', path: 'site' } as PublishTarget),
  /** Only on its way to the server. It never comes back, so the field empties once the key is stored. */
  privateKey: '',
})
const toSettings = ({ privateKey: _, ...fields }: ReturnType<typeof siteFields>) => ({
  ...fields,
  accentColor: fields.accentColor || null,
  footerMarkdown: fields.footerMarkdown || null,
})

function SiteForm({
  site,
  onKeep,
  onDone,
}: {
  site: PublishSite | null
  /** The dialog goes on with this state of the site. */
  onKeep(site: PublishSite): void
  onDone(): void
}) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const { base, form, overtaken, set, saved, overtake, open } = useFormDraft(() => siteFields(site))
  const { target, privateKey } = form
  const moved = site !== null && targetLabel(target) !== targetLabel(base.target)
  const [removeOldFiles, setRemoveOldFiles] = useState(true)
  const [publicKey, setPublicKey] = useState(site?.sshPublicKey ?? null)
  const [busy, setBusy] = useState(false)
  const [hostKey, setHostKey] = useState<HostKey | null>(null)
  const [reading, setReading] = useState(false)
  const [testing, setTesting] = useState(false)
  const [test, setTest] = useState<PublishTestResult | null>(null)
  const setTarget = (next: PublishTarget) => set({ target: next })
  const sftp = target.kind === 'sftp' ? target : null
  const setSftp = (change: Partial<typeof emptySftp>) => {
    if (sftp) setTarget({ ...sftp, ...change })
    setTest(null)
  }

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    const key = privateKey.trim() ? { sshPrivateKey: privateKey.trim() } : {}
    try {
      const result = site
        ? await api.publishing.update(site.id, {
            ...changeFrom(toSettings(base), toSettings(form)),
            ...key,
            ...(moved ? { removeOldFiles } : {}),
          })
        : await api.publishing.create({ ...toSettings(form), ...key })
      await client.invalidateQueries({ queryKey: keys.publishing() })
      setPublicKey(result.sshPublicKey)
      const complete = saved(form, siteFields(result))
      // A key made just now is on no server yet, so the first run waits for "Publish now".
      const waits = !site && result.target.kind === 'sftp' && !key.sshPrivateKey
      notifySuccess(
        t(
          !complete
            ? 'common.savedNotAll'
            : site
              ? 'admin.updated'
              : waits
                ? 'admin.publish.createdPutKey'
                : 'admin.publish.created',
        ),
      )
      if (!open.current) return
      // A new SFTP site stays open: its public key must go to the server before the first upload works.
      if (complete && (site || result.target.kind !== 'sftp')) onDone()
      else onKeep(result)
    } catch (error) {
      const sites = isStale(error) ? await api.publishing.sites().catch(() => []) : []
      const now = sites.find((s) => s.id === site?.id)
      if (!open.current) {
        const typed = form.footerMarkdown === base.footerMarkdown ? undefined : form.footerMarkdown
        return notifyNotSaved(form.name, error, typed)
      }
      if (!now) return notifyError(error)
      overtake(siteFields(now))
      setPublicKey(now.sshPublicKey)
      setTest(null)
      onKeep(now)
    } finally {
      setBusy(false)
    }
  }

  const readHostKey = async () => {
    if (!sftp) return
    setReading(true)
    try {
      setHostKey(await api.publishing.hostKey(sftp.host.trim(), sftp.port))
    } catch (error) {
      notifyError(error)
    } finally {
      setReading(false)
    }
  }

  const runTest = async () => {
    if (!site) return
    setTesting(true)
    setTest(null)
    try {
      setTest(await api.publishing.test(site.id, target))
    } catch (error) {
      notifyError(error)
    } finally {
      setTesting(false)
    }
  }

  const renewKey = () =>
    site &&
    modalsConfirm({
      title: t('admin.publish.newKey'),
      message: t('admin.publish.newKeyHint'),
      confirmLabel: t('admin.publish.newKey'),
      danger: true,
      onConfirm: async () => {
        try {
          const saved = await api.publishing.newKey(site.id)
          setPublicKey(saved.sshPublicKey)
          void client.invalidateQueries({ queryKey: keys.publishing() })
          notifySuccess(t('admin.publish.newKeyDone'))
        } catch (error) {
          notifyError(error)
        }
      },
    })

  return (
    <form onSubmit={submit}>
      <Stack>
        {overtaken && <ChangedMeanwhile own={!sameValue(base, form)} />}
        <SimpleGrid cols={{ base: 1, sm: 2 }} style={{ alignItems: 'end' }}>
          <TextInput
            data-autofocus
            label={t('admin.siteName')}
            value={form.name}
            required
            onChange={(e) => set({ name: e.currentTarget.value })}
            data-testid="site-name"
          />
          <RootPagePicker
            label={t('admin.siteRoot')}
            value={form.rootPageId}
            current={site ? { value: site.root.id, label: site.root.title || t('admin.publish.hiddenRoot') } : null}
            onChange={(id) => set({ rootPageId: id })}
          />
          <TextInput
            label={t('admin.siteBaseUrl')}
            description={t('admin.publish.baseUrlHint')}
            type="url"
            value={form.baseUrl}
            required
            onChange={(e) => set({ baseUrl: e.currentTarget.value })}
            data-testid="site-base-url"
          />
          <Select
            label={t('admin.siteLanguage')}
            description={t('admin.publish.languageHint')}
            value={form.language}
            data={[
              { value: 'en', label: 'English' },
              { value: 'de', label: 'Deutsch' },
            ]}
            allowDeselect={false}
            onChange={(value) => value && set({ language: value })}
          />
          <TextInput
            label={t('admin.siteFilePattern')}
            description={t('admin.publish.patternHint')}
            value={form.filePattern}
            required
            onChange={(e) => set({ filePattern: e.currentTarget.value })}
          />
          <TextInput
            label={t('admin.siteLinkPattern')}
            description={t('admin.publish.linkPatternHint')}
            value={form.linkPattern}
            required
            onChange={(e) => set({ linkPattern: e.currentTarget.value })}
          />
          <ColorInput
            label={t('admin.siteAccent')}
            value={form.accentColor}
            format="hex"
            withEyeDropper={false}
            onChange={(v) => set({ accentColor: v })}
          />
        </SimpleGrid>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <SitePicture
            label={t('admin.publish.logo')}
            description={t('admin.publish.logoHint')}
            fileId={form.logoFileId}
            pageId={form.rootPageId}
            onChange={(id) => set({ logoFileId: id })}
            testId="site-logo"
          />
          <SitePicture
            label={t('admin.publish.favicon')}
            description={t('admin.publish.faviconHint')}
            fileId={form.faviconFileId}
            pageId={form.rootPageId}
            onChange={(id) => set({ faviconFileId: id })}
            testId="site-favicon"
          />
        </SimpleGrid>
        <Textarea
          label={t('admin.siteFooter')}
          autosize
          minRows={2}
          value={form.footerMarkdown}
          onChange={(e) => set({ footerMarkdown: e.currentTarget.value })}
        />
        <Group>
          <Switch
            label={t('admin.siteNoIndex')}
            checked={form.noIndex}
            onChange={(e) => set({ noIndex: e.currentTarget.checked })}
          />
          <Switch
            label={t('common.enabled')}
            checked={form.enabled}
            onChange={(e) => set({ enabled: e.currentTarget.checked })}
          />
        </Group>

        <Stack gap="xs" className="tp-publish-target">
          <Text fz="sm" fw={600}>
            {t('admin.siteTarget')}
          </Text>
          <SegmentedControl
            value={target.kind}
            onChange={(kind) => {
              setTest(null)
              setTarget(
                kind === 'sftp'
                  ? base.target.kind === 'sftp'
                    ? base.target
                    : emptySftp
                  : base.target.kind === 'folder'
                    ? base.target
                    : { kind: 'folder', path: 'site' },
              )
            }}
            data={(['folder', 'sftp'] as const).map((k) => ({ value: k, label: t(`admin.targetKinds.${k}`) }))}
          />
          {target.kind === 'folder' ? (
            <TextInput
              label={t('admin.folderPath')}
              description={t('admin.publish.folderHint')}
              value={target.path}
              required
              onChange={(e) => {
                setTarget({ kind: 'folder', path: e.currentTarget.value })
                setTest(null)
              }}
              data-testid="site-folder"
            />
          ) : (
            sftp && (
              <>
                <SimpleGrid cols={{ base: 1, sm: 2 }}>
                  <TextInput
                    label={t('admin.sftpHost')}
                    value={sftp.host}
                    required
                    onChange={(e) => setSftp({ host: e.currentTarget.value })}
                  />
                  <NumberInput
                    label={t('admin.sftpPort')}
                    value={sftp.port}
                    min={1}
                    max={65535}
                    onChange={(v) => setSftp({ port: Number(v) || 22 })}
                  />
                  <TextInput
                    label={t('admin.sftpUser')}
                    value={sftp.username}
                    required
                    onChange={(e) => setSftp({ username: e.currentTarget.value })}
                  />
                  <TextInput
                    label={t('admin.sftpPath')}
                    value={sftp.path}
                    required
                    onChange={(e) => setSftp({ path: e.currentTarget.value })}
                  />
                </SimpleGrid>
                <Group align="flex-end" gap="xs" wrap="nowrap">
                  <TextInput
                    style={{ flex: 1 }}
                    label={t('admin.sftpFingerprint')}
                    description={t('admin.publish.fingerprintHint')}
                    placeholder="SHA256:…"
                    value={sftp.hostKeyFingerprint}
                    required
                    styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
                    onChange={(e) => setSftp({ hostKeyFingerprint: e.currentTarget.value.trim() })}
                  />
                  <Button
                    variant="default"
                    leftSection={<ShieldCheck size={15} />}
                    loading={reading}
                    disabled={!sftp.host.trim()}
                    onClick={() => void readHostKey()}
                  >
                    {t('admin.publish.readHostKey')}
                  </Button>
                </Group>
                <PasswordInput
                  label={t('admin.sftpPrivateKey')}
                  description={t(site?.sshPublicKey ? 'admin.publish.keyStored' : 'admin.publish.keyHint')}
                  placeholder={site?.sshPublicKey ? t('admin.publish.keyStoredPlaceholder') : undefined}
                  value={privateKey}
                  autoComplete="off"
                  onChange={(e) => set({ privateKey: e.currentTarget.value })}
                />
              </>
            )
          )}
          {target.kind === 'sftp' && publicKey && (
            <Stack gap={4}>
              <Group justify="space-between">
                <Text fz="sm" fw={500}>
                  {t('admin.sftpPublicKey')}
                </Text>
                <Group gap={4}>
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    leftSection={<Copy size={13} />}
                    onClick={() =>
                      copyText(publicKey).then(() => notifySuccess(t('admin.publish.keyCopied')), notifyError)
                    }
                  >
                    {t('admin.publish.copy')}
                  </Button>
                  {site && (
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      color="red"
                      leftSection={<KeyRound size={13} />}
                      onClick={renewKey}
                    >
                      {t('admin.publish.newKey')}
                    </Button>
                  )}
                </Group>
              </Group>
              <Code block style={{ wordBreak: 'break-all', whiteSpace: 'pre-wrap' }}>
                {publicKey}
              </Code>
              <Text fz="xs" c="dimmed">
                {t('admin.publish.publicKeyHint')}
              </Text>
            </Stack>
          )}
          {moved && (
            <Checkbox
              checked={removeOldFiles}
              onChange={(e) => setRemoveOldFiles(e.currentTarget.checked)}
              label={t('admin.publish.removeOldFiles')}
              description={t('admin.publish.removeOldFilesHint', { target: targetLabel(base.target) })}
              data-testid="remove-old-files"
            />
          )}
          {site && (
            <Group gap="xs">
              <Button
                variant="default"
                leftSection={<PlugZap size={15} />}
                loading={testing}
                onClick={() => void runTest()}
                data-testid="test-target"
              >
                {t('admin.publish.test')}
              </Button>
              <Text fz="xs" c="dimmed">
                {t('admin.publish.testHint')}
              </Text>
            </Group>
          )}
          {test && (
            <Alert
              color={test.ok ? 'teal' : 'red'}
              variant="light"
              title={t(test.ok ? 'admin.publish.testOk' : 'admin.publish.testFailed')}
              data-testid="test-result"
            >
              {test.error && <Text fz="sm">{test.error}</Text>}
              {test.hostKeyFingerprint && (
                <Text fz="xs" mt={4}>
                  {t('admin.publish.serverKey')}: <Code>{test.hostKeyFingerprint}</Code>
                </Text>
              )}
            </Alert>
          )}
        </Stack>

        <Group justify="flex-end">
          <Button variant="default" onClick={onDone}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" loading={busy} disabled={!form.name.trim() || !form.rootPageId} data-testid="save-site">
            {t('common.save')}
          </Button>
        </Group>
      </Stack>
      <Modal opened={Boolean(hostKey)} onClose={() => setHostKey(null)} title={t('admin.publish.hostKeyTitle')}>
        {hostKey && sftp && (
          <Stack>
            <Text fz="sm">{t('admin.publish.hostKeyShown', { host: sftp.host, keyType: hostKey.keyType })}</Text>
            <Code block fz="sm" data-testid="host-key">
              {hostKey.fingerprint}
            </Code>
            <Alert color="yellow" variant="light">
              <Text fz="sm">{t('admin.publish.hostKeyCompare')}</Text>
              <Code block mt={6} fz="xs">
                ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
              </Code>
            </Alert>
            {sftp.hostKeyFingerprint && sftp.hostKeyFingerprint !== hostKey.fingerprint && (
              <Alert color="red" variant="light">
                <Text fz="sm">{t('admin.publish.hostKeyDiffers', { known: sftp.hostKeyFingerprint })}</Text>
              </Alert>
            )}
            <Group justify="flex-end">
              <Button variant="default" onClick={() => setHostKey(null)}>
                {t('common.cancel')}
              </Button>
              <Button
                onClick={() => {
                  setSftp({ hostKeyFingerprint: hostKey.fingerprint })
                  setHostKey(null)
                }}
              >
                {t('admin.publish.hostKeyAccept')}
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>
    </form>
  )
}

function Runs({ site }: { site: PublishSite }) {
  const { t } = useTranslation()
  const time = useTime()
  const runs = useQuery({
    queryKey: runsKey(site.id),
    queryFn: () => api.publishing.runs(site.id),
    // Only a finished run sends an event; while one waits or runs, the list looks again now and then.
    refetchInterval: (query) =>
      query.state.data?.items.some((run) => run.status === 'queued' || run.status === 'running') ? 3000 : false,
  })
  return (
    <QueryState query={runs} empty={t('admin.noRuns')} isEmpty={(d) => d.items.length === 0}>
      {(data) => (
        <Stack gap="sm" data-testid="run-list">
          {data.items.map((run) => (
            <div key={run.id} className="tp-run" data-testid="run">
              <Group justify="space-between">
                <Badge variant="light" color={runColor(run.status)} tt="none" data-testid="run-status">
                  {t(`admin.runStatus.${run.status}`)}
                </Badge>
                <Text fz="xs" c="dimmed">
                  {run.startedAt ? time.date(run.startedAt, true) : t('admin.publish.notStarted')}
                  {run.startedAt && run.finishedAt
                    ? ` · ${t('admin.publish.duration', {
                        seconds: Math.max(
                          1,
                          Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000),
                        ),
                      })}`
                    : ''}
                </Text>
              </Group>
              {run.status !== 'queued' && (
                <Text fz="sm" mt={4}>
                  {t('admin.runCounts', { pages: run.pages, uploaded: run.uploaded, deleted: run.deleted })}
                </Text>
              )}
              {run.error && (
                <Alert color="red" variant="light" mt={6} p="xs">
                  <Text fz="sm">{run.error}</Text>
                </Alert>
              )}
              {run.warnings.length > 0 && (
                <details className="tp-run-warnings">
                  <summary>
                    <Text component="span" fz="xs" c="dimmed">
                      {t('admin.publish.warningCount', { count: run.warnings.length })}
                    </Text>
                  </summary>
                  <List size="xs" mt={4} spacing={2}>
                    {run.warnings.map((warning) => (
                      <List.Item key={warning}>{warning}</List.Item>
                    ))}
                  </List>
                </details>
              )}
            </div>
          ))}
          <Group justify="flex-end">
            <Button
              size="compact-sm"
              variant="subtle"
              leftSection={<ExternalLink size={13} />}
              component="a"
              href={site.baseUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t('admin.publish.openSite')}
            </Button>
          </Group>
        </Stack>
      )}
    </QueryState>
  )
}
