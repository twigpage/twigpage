import type { Store } from '@blocknote/core'
import type {
  VersionError,
  VersioningController,
  VersioningState,
  VersionOperationResult,
  VersionSnapshot,
} from '@blocknote/core/extensions'
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  CloseButton,
  Group,
  Loader,
  Menu,
  ScrollArea,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
  Tooltip,
  UnstyledButton,
} from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { Bot, Eye, History, MoreHorizontal, Pencil, RotateCcw, Tag } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client.ts'
import { keys } from '../../api/queries.ts'
import { Modal } from '../../lib/Modal.tsx'
import { once } from '../../lib/once.ts'
import { useTime } from '../../lib/time.ts'
import { useEditorEnv } from '../context.tsx'
import { versionOf } from './api.ts'
import type { DiffState } from './diffView.ts'
import { authorLabels, errorKey, versionTitle } from './labels.ts'

type Mode = 'version' | 'previous' | 'current'
/** `id` is `current` for the live state; `mode` then does not matter. */
type Selected = { id: string; mode: Mode }
const CURRENT: Selected = { id: 'current', mode: 'version' }

function useStore<T>(store: Store<T> | undefined, fallback: T): T {
  const subscribe = useCallback((listener: () => void) => store?.subscribe(listener) ?? (() => {}), [store])
  return useSyncExternalStore(subscribe, () => store?.state ?? fallback)
}

const LIVE: VersioningState = { mode: 'live' }
const NO_DIFF: DiffState = { summary: null }

/** Side panel with the versions of the page. While it is open, the editor shows the selected version read-only. */
export function VersionsPanel() {
  const { t } = useTranslation()
  const env = useEditorEnv()
  const versioning = env.editor.getExtension('versioning') as VersioningController | undefined
  const diffStore = (env.editor.getExtension('diffVersioning') as { store: Store<DiffState> } | undefined)?.store
  const state = useStore(versioning?.store, LIVE)
  const diff = useStore(diffStore, NO_DIFF)
  const [selected, setSelected] = useState<Selected>(CURRENT)
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | null>(null)
  const [openFailed, setOpenFailed] = useState(false)
  const [naming, setNaming] = useState<{ id: string | null; name: string } | null>(null)
  const [restoring, setRestoring] = useState<VersionSnapshot | null>(null)
  const canChange = env.canEdit

  const report = useCallback(
    (result: VersionOperationResult) => {
      if (result.status === 'error') setMessage({ kind: 'error', text: t(errorKey(result.error)) })
      return result.status === 'done'
    },
    [t],
  )

  const open = useCallback(() => {
    if (!versioning) return
    try {
      versioning.open()
      setOpenFailed(false)
      void versioning.list().then(report)
    } catch (error) {
      // The live binding is not there yet (page still loading) or another preview is open.
      console.warn('Version history could not open', error)
      setOpenFailed(true)
    }
  }, [versioning, report])

  useEffect(() => {
    open()
    return () => versioning?.close()
  }, [open, versioning])

  // Another person or an agent created or restored a version: the live event refreshes this query.
  const changed = useQuery({
    queryKey: keys.versions(env.pageId),
    queryFn: () => api.versions(env.pageId),
    staleTime: Number.POSITIVE_INFINITY,
  }).dataUpdatedAt
  const firstUpdate = useRef(changed)
  useEffect(() => {
    if (changed !== firstUpdate.current && versioning?.store.state.mode === 'versions') void versioning.list()
  }, [changed, versioning])

  const history = state.mode === 'versions' ? (state.history.data ?? []) : []
  const previousOf = (id: string): string | null => {
    const index = history.findIndex((snapshot) => snapshot.id === id)
    return index >= 0 ? (history[index + 1]?.id ?? null) : null
  }

  const show = async (next: Selected) => {
    if (!versioning) return
    setMessage(null)
    setSelected(next)
    if (next.id === 'current') return report(await versioning.select({ type: 'current' }))
    if (next.mode === 'current') return report(await versioning.select({ type: 'current' }, { compareTo: next.id }))
    const previous = previousOf(next.id)
    if (next.mode === 'previous' && previous)
      return report(await versioning.select({ type: 'snapshot', id: next.id }, { compareTo: previous }))
    return report(await versioning.select({ type: 'snapshot', id: next.id }))
  }

  const restore = async (snapshot: VersionSnapshot) => {
    if (!versioning) return
    setRestoring(null)
    setMessage(null)
    const result = await once(`restore version of ${env.pageId}`, () => versioning.restore(snapshot.id))
    if (!result || !report(result)) return
    // The controller ends the preview after a restore; open it again on the new current state.
    setSelected(CURRENT)
    open()
    setMessage({ kind: 'success', text: t('editor.versions.restored') })
  }

  const saveName = async (event: FormEvent) => {
    event.preventDefault()
    if (!versioning || !naming) return
    const name = naming.name.trim()
    const result = await once(`version of ${env.pageId}`, () =>
      naming.id === null ? versioning.create(name) : versioning.rename(naming.id, name || undefined),
    )
    // Only the dialog that was sent: the person may have opened the next one meanwhile.
    if (result && report(result)) setNaming((now) => (now === naming ? null : now))
  }

  const busy = state.mode === 'versions' && (state.restoring || state.pending !== undefined)
  const selectedSnapshot = selected.id === 'current' ? null : history.find((s) => s.id === selected.id)
  const comparing = selected.id !== 'current' && selected.mode !== 'version'

  return (
    <aside
      className="tp-editor-panel tp-versions-panel"
      aria-label={t('editor.versions.title')}
      data-testid="versions-panel"
    >
      <Group className="tp-versions-header" justify="space-between" wrap="nowrap" gap="xs">
        <Group gap={8} wrap="nowrap">
          <History size={18} aria-hidden />
          <Text fw={600}>{t('editor.versions.title')}</Text>
          {busy ? <Loader size={14} aria-label={t('common.loading')} /> : null}
        </Group>
        <CloseButton
          aria-label={t('editor.versions.close')}
          onClick={() => env.openPanel(null)}
          data-testid="versions-close"
        />
      </Group>

      <Stack gap="xs" className="tp-versions-top">
        <Text size="xs" c="dimmed" className="tp-versions-notice">
          <Eye size={13} aria-hidden /> {t('editor.versions.previewNotice')}
        </Text>
        {canChange ? (
          <Button
            variant="light"
            size="xs"
            leftSection={<Tag size={14} />}
            onClick={() => setNaming({ id: null, name: '' })}
            disabled={state.mode !== 'versions' || busy}
            data-testid="versions-name-current"
          >
            {t('editor.versions.nameCurrent')}
          </Button>
        ) : null}
        {openFailed ? (
          <Alert color="yellow" p="xs">
            <Group justify="space-between" gap="xs">
              <Text size="sm">{t('editor.versions.errors.open')}</Text>
              <Button size="compact-xs" variant="subtle" onClick={open}>
                {t('common.retry')}
              </Button>
            </Group>
          </Alert>
        ) : null}
        {message ? (
          <Alert
            color={message.kind === 'error' ? 'red' : 'green'}
            p="xs"
            withCloseButton
            onClose={() => setMessage(null)}
            data-testid={message.kind === 'error' ? 'versions-error' : 'versions-success'}
          >
            <Text size="sm">{message.text}</Text>
          </Alert>
        ) : null}
      </Stack>

      {/* The rows keep the same distance to both edges; the narrow scrollbar lies in that distance. */}
      <ScrollArea className="tp-versions-list" type="auto" scrollbarSize={8}>
        <Stack gap={2} px={8} py="xs" role="listbox" aria-label={t('editor.versions.title')}>
          <VersionRow
            selected={selected.id === 'current'}
            title={t('editor.versions.current')}
            subtitle={t('editor.versions.currentHint')}
            onSelect={() => void show(CURRENT)}
            testId="version-row-current"
          />
          {history.map((snapshot) => (
            <SnapshotRow
              key={snapshot.id}
              snapshot={snapshot}
              selected={selected.id === snapshot.id}
              canChange={canChange}
              onSelect={() => void show({ id: snapshot.id, mode: 'version' })}
              onCompare={(mode) => void show({ id: snapshot.id, mode })}
              onRename={() => setNaming({ id: snapshot.id, name: snapshot.name ?? '' })}
              onRestore={() => setRestoring(snapshot)}
              hasPrevious={previousOf(snapshot.id) !== null}
            />
          ))}
          {state.mode === 'versions' && state.history.status === 'pending' && history.length === 0 ? (
            <Group justify="center" p="md">
              <Loader size="sm" />
            </Group>
          ) : null}
          {state.mode === 'versions' && state.history.status === 'success' && history.length === 0 ? (
            <Text size="sm" c="dimmed" p="sm" data-testid="versions-empty">
              {t('editor.versions.empty')}
            </Text>
          ) : null}
          {state.mode === 'versions' && state.history.status === 'error' ? (
            <HistoryError error={state.history.error} onRetry={() => void versioning?.list().then(report)} />
          ) : null}
          {state.mode === 'versions' && state.nextCursor ? (
            <Button
              variant="subtle"
              size="xs"
              onClick={() => void versioning?.loadMore().then(report)}
              loading={state.history.status === 'pending'}
              data-testid="versions-load-more"
            >
              {t('editor.versions.loadMore')}
            </Button>
          ) : null}
        </Stack>
      </ScrollArea>

      {selectedSnapshot ? (
        <SelectedVersion
          snapshot={selectedSnapshot}
          mode={selected.mode}
          hasPrevious={previousOf(selectedSnapshot.id) !== null}
          summary={comparing ? diff.summary : null}
          busy={busy}
          canChange={canChange}
          onMode={(mode) => void show({ id: selectedSnapshot.id, mode })}
          onRestore={() => setRestoring(selectedSnapshot)}
        />
      ) : null}

      <Modal
        opened={naming !== null}
        onClose={() => setNaming(null)}
        title={naming?.id ? t('editor.versions.renameTitle') : t('editor.versions.nameTitle')}
      >
        <form onSubmit={saveName}>
          <Stack>
            <TextInput
              label={t('editor.versions.nameLabel')}
              placeholder={t('editor.versions.namePlaceholder')}
              description={naming?.id ? t('editor.versions.nameHint') : undefined}
              value={naming?.name ?? ''}
              onChange={(event) => {
                const name = event.currentTarget.value
                setNaming((current) => current && { ...current, name })
              }}
              maxLength={200}
              data-autofocus
              required={naming?.id === null}
              data-testid="version-name-input"
            />
            <Group justify="flex-end">
              <Button variant="default" onClick={() => setNaming(null)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" data-testid="version-name-save">
                {t('common.save')}
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      <RestoreDialog snapshot={restoring} onCancel={() => setRestoring(null)} onConfirm={restore} />
    </aside>
  )
}

function HistoryError({ error, onRetry }: { error: VersionError; onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <Alert color="red" p="xs" data-testid="versions-error">
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Text size="sm">{t(errorKey(error))}</Text>
        <Button size="compact-xs" variant="subtle" onClick={onRetry}>
          {t('common.retry')}
        </Button>
      </Group>
    </Alert>
  )
}

interface RowProps {
  selected: boolean
  title: string
  subtitle?: React.ReactNode
  badge?: React.ReactNode
  actions?: React.ReactNode
  onSelect: () => void
  testId: string
}

function VersionRow({ selected, title, subtitle, badge, actions, onSelect, testId }: RowProps) {
  return (
    <div className="tp-version-row" data-selected={selected || undefined}>
      <UnstyledButton
        className="tp-version-row-main"
        onClick={onSelect}
        role="option"
        aria-selected={selected}
        data-testid={testId}
      >
        <Group gap={6} wrap="nowrap">
          <Text size="sm" fw={600} truncate="end" className="tp-version-title">
            {title}
          </Text>
          {badge}
        </Group>
        {subtitle ? (
          <Text size="xs" c="dimmed" component="div" className="tp-version-subtitle">
            {subtitle}
          </Text>
        ) : null}
      </UnstyledButton>
      {actions}
    </div>
  )
}

interface SnapshotRowProps {
  snapshot: VersionSnapshot
  selected: boolean
  canChange: boolean
  hasPrevious: boolean
  onSelect: () => void
  onCompare: (mode: Mode) => void
  onRename: () => void
  onRestore: () => void
}

function SnapshotRow({
  snapshot,
  selected,
  canChange,
  hasPrevious,
  onSelect,
  onCompare,
  onRename,
  onRestore,
}: SnapshotRowProps) {
  const { t } = useTranslation()
  const time = useTime()
  const version = versionOf(snapshot)
  const authors = authorLabels(t, version.authors)
  const shown = authors.slice(0, 2)
  return (
    <VersionRow
      selected={selected}
      onSelect={onSelect}
      testId={`version-row-${snapshot.id}`}
      title={versionTitle(t, version)}
      badge={
        version.name && version.kind !== 'named' ? (
          <Badge size="xs" variant="light" color="gray">
            {t(`editor.versions.kind.${version.kind}`)}
          </Badge>
        ) : null
      }
      subtitle={
        <>
          <Tooltip label={time.date(version.createdAt, true)} openDelay={300}>
            <span>{time.relative(version.createdAt)}</span>
          </Tooltip>
          {authors.length > 0 ? (
            <span className="tp-version-authors">
              {' · '}
              {shown.map((author, index) => (
                <span key={`${author.name}-${author.agent}`}>
                  {index > 0 ? ', ' : ''}
                  {author.name}
                  {author.agent ? (
                    <Tooltip label={t('editor.versions.agent')}>
                      <Bot size={12} className="tp-version-agent" aria-label={t('editor.versions.agent')} />
                    </Tooltip>
                  ) : null}
                </span>
              ))}
              {authors.length > shown.length
                ? ` ${t('editor.versions.andMore', { count: authors.length - shown.length })}`
                : ''}
            </span>
          ) : null}
        </>
      }
      actions={
        <Menu position="bottom-end" withinPortal>
          <Menu.Target>
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              className="tp-version-menu"
              aria-label={t('editor.versions.versionActions')}
              data-testid={`version-menu-${snapshot.id}`}
            >
              <MoreHorizontal size={16} />
            </ActionIcon>
          </Menu.Target>
          <Menu.Dropdown>
            <Menu.Item
              leftSection={<Eye size={14} />}
              onClick={() => onCompare('current')}
              data-testid="version-compare-current"
            >
              {t('editor.versions.compareCurrent')}
            </Menu.Item>
            <Menu.Item
              leftSection={<Eye size={14} />}
              onClick={() => onCompare('previous')}
              disabled={!hasPrevious}
              data-testid="version-compare-previous"
            >
              {t('editor.versions.comparePrevious')}
            </Menu.Item>
            {canChange ? (
              <>
                <Menu.Divider />
                <Menu.Item leftSection={<Pencil size={14} />} onClick={onRename} data-testid="version-rename">
                  {t('editor.versions.rename')}
                </Menu.Item>
                <Menu.Item leftSection={<RotateCcw size={14} />} onClick={onRestore} data-testid="version-restore">
                  {t('editor.versions.restore')}
                </Menu.Item>
              </>
            ) : null}
          </Menu.Dropdown>
        </Menu>
      }
    />
  )
}

interface SelectedProps {
  snapshot: VersionSnapshot
  mode: Mode
  hasPrevious: boolean
  summary: DiffState['summary']
  busy: boolean
  canChange: boolean
  onMode: (mode: Mode) => void
  onRestore: () => void
}

function SelectedVersion({ snapshot, mode, hasPrevious, summary, busy, canChange, onMode, onRestore }: SelectedProps) {
  const { t } = useTranslation()
  const data = useMemo(
    () => [
      { value: 'version', label: t('editor.versions.modeVersionShort') },
      { value: 'previous', label: t('editor.versions.modePreviousShort'), disabled: !hasPrevious },
      { value: 'current', label: t('editor.versions.modeCurrentShort') },
    ],
    [t, hasPrevious],
  )
  const description = {
    version: t('editor.versions.modeVersion'),
    previous: t('editor.versions.modePrevious'),
    current: t('editor.versions.modeCurrent'),
  }[mode]
  return (
    <Stack gap="xs" className="tp-versions-selected" data-testid="version-selected">
      <Text size="sm" fw={600} truncate="end">
        {versionTitle(t, versionOf(snapshot))}
      </Text>
      <SegmentedControl
        size="xs"
        fullWidth
        value={mode}
        onChange={(value) => onMode(value as Mode)}
        data={data}
        disabled={busy}
        aria-label={t('editor.versions.show')}
        data-testid="version-mode"
      />
      <Text size="xs" c="dimmed">
        {mode === 'previous' && !hasPrevious ? t('editor.versions.firstVersion') : description}
      </Text>
      {mode !== 'version' && summary ? <Legend summary={summary} /> : null}
      {canChange ? (
        <Button
          leftSection={<RotateCcw size={14} />}
          onClick={onRestore}
          disabled={busy}
          data-testid="version-restore-selected"
        >
          {t('editor.versions.restore')}
        </Button>
      ) : null}
    </Stack>
  )
}

function Legend({ summary }: { summary: NonNullable<DiffState['summary']> }) {
  const { t } = useTranslation()
  const total = summary.added + summary.changed + summary.removed + summary.moved
  if (total === 0)
    return (
      <Text size="sm" data-testid="version-legend">
        {t('editor.versions.noChanges')}
      </Text>
    )
  const items = [
    ['added', summary.added],
    ['changed', summary.changed],
    ['removed', summary.removed],
    ['moved', summary.moved],
  ] as const
  return (
    <Group gap={6} aria-label={t('editor.versions.legend')} data-testid="version-legend">
      {items.map(([kind, count]) => (
        <span key={kind} className={`tp-diff-legend tp-diff-legend-${kind}`} data-count={count}>
          {t(`editor.versions.${kind}`)} <strong>{count}</strong>
        </span>
      ))}
    </Group>
  )
}

function RestoreDialog({
  snapshot,
  onCancel,
  onConfirm,
}: {
  snapshot: VersionSnapshot | null
  onCancel: () => void
  onConfirm: (snapshot: VersionSnapshot) => void
}) {
  const { t } = useTranslation()
  const time = useTime()
  return (
    <Modal opened={snapshot !== null} onClose={onCancel} title={t('editor.versions.restoreTitle')}>
      {snapshot ? (
        <Stack>
          <Text size="sm">{t('editor.versions.restoreText', { date: time.date(snapshot.createdAt, true) })}</Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={onCancel}>
              {t('common.cancel')}
            </Button>
            <Button color="red" onClick={() => onConfirm(snapshot)} data-testid="version-restore-confirm">
              {t('editor.versions.restoreConfirm')}
            </Button>
          </Group>
        </Stack>
      ) : null}
    </Modal>
  )
}
