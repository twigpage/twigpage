import { ActionIcon, Alert, Avatar, Button, Group, Select, Skeleton, Stack, Text, Tooltip } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { GrantWithName, Page, Role, SaveGrants } from '@twigpage/schema/api'
import type { TFunction } from 'i18next'
import { AlertTriangle, Globe, Link2, Lock, Undo2, Users, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { keys, queries } from '../api/queries.ts'
import { useCurrentUser } from '../app/current-user.ts'
import { ChangedMeanwhile } from '../lib/ChangedMeanwhile.tsx'
import { copyText } from '../lib/clipboard.ts'
import { modalsConfirm } from '../lib/confirm.tsx'
import { useWhileOpen } from '../lib/gone.ts'
import { Modal } from '../lib/Modal.tsx'
import { notifyError } from '../lib/notify.ts'
import { PeoplePicker, type Pick } from '../lib/PeoplePicker.tsx'
import { PersonAvatar } from '../lib/PersonAvatar.tsx'
import { absolutePageUrl } from '../lib/page-url.ts'
import { type GrantDraft, grantChanges, isChanged, ROLE_ORDER, shareWarnings, subjectKey } from './grants.ts'
import { PublishingInfo } from './PublishingInfo.tsx'
import { useGrantDraft } from './useGrantDraft.ts'

export function ShareDialog({ page, opened, onClose }: { page: Page; opened: boolean; onClose(): void }) {
  const { t } = useTranslation()
  return (
    <Modal
      opened={opened}
      onClose={onClose}
      size={540}
      title={t('share.title', { title: page.title || t('common.untitled') })}
      data-testid="share-dialog"
    >
      {opened && <ShareBody page={page} onClose={onClose} />}
    </Modal>
  )
}

function ShareBody({ page, onClose }: { page: Page; onClose(): void }) {
  const { t } = useTranslation()
  const close = useWhileOpen(onClose)
  const me = useCurrentUser()
  const client = useQueryClient()
  const access = useQuery(queries.access(page.id))
  const spaces = useQuery(queries.spaces()).data
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: keys.access(page.id) }),
      client.invalidateQueries({ queryKey: keys.page(page.id) }),
      client.invalidateQueries({ queryKey: keys.tree() }),
    ])
  }
  const send = async (body: SaveGrants) => {
    const saved = await api.saveGrants(page.id, body)
    client.setQueryData(keys.access(page.id), saved)
    void refresh()
    return saved
  }
  const { draft, saving, ...edit } = useGrantDraft(page.id, access, send, page.title || t('common.untitled'))
  const canManage = page.role === 'full'
  const info = access.data

  if (!info) {
    return access.isError ? (
      <Text c="red" fz="sm">
        {t('errors.generic')}
      </Text>
    ) : (
      <Stack gap="sm">
        <Skeleton h={14} w="60%" />
        <Skeleton h={36} />
        <Skeleton h={36} />
      </Stack>
    )
  }

  const own = info.source.kind === 'self'
  const sourceName =
    info.source.kind === 'space'
      ? (info.source.title ?? spaces?.find((s) => s.id === info.source.id)?.name ?? '')
      : (info.source.title ?? t('common.untitled'))
  const editing = canManage && draft !== null
  const shown = draft?.grants ?? info.grants
  const warnings = editing ? shareWarnings(draft.base.grants, draft.grants, me.user.id, me.isAdmin) : null
  const dirty = editing && isChanged(draft, page.id)

  const save = async () => {
    if (!(await edit.save())) return
    notifications.show({ message: t('share.saved'), autoClose: 2000 })
    close()
  }

  const inherit = () =>
    modalsConfirm({
      title: t('share.inheritConfirm'),
      message: t('share.inheritHint'),
      confirmLabel: t('share.inherit'),
      onConfirm: async () => {
        try {
          await api.inheritGrants(page.id)
          // Refresh first: with the old data still loaded, the draft would start from the old grants again.
          await refresh()
          edit.reset()
          notifications.show({ message: t('share.saved'), autoClose: 2000 })
        } catch (error) {
          notifyError(error)
        }
      },
    })

  const changes = editing ? grantChanges(draft.base.grants, draft.grants) : null
  const hasEveryone = shown.some((g) => g.subject.kind === 'everyone')

  return (
    <Stack gap="md">
      <Group justify="space-between" gap="xs" className="tp-share-source">
        <Group gap={8} wrap="nowrap" flex="1 1 220px">
          {own || draft ? <Lock size={15} /> : <Users size={15} />}
          <Text fz="sm" c="dimmed">
            {own || draft
              ? t('share.ownPermissions')
              : info.source.kind === 'space'
                ? t('share.inheritedFromSpace', { source: sourceName })
                : t('share.inheritedFrom', { source: sourceName })}
          </Text>
        </Group>
        {canManage && own && (
          <Button size="compact-xs" variant="subtle" leftSection={<Undo2 size={13} />} onClick={inherit}>
            {t('share.inherit')}
          </Button>
        )}
      </Group>

      {editing && <Overtaken draft={draft} targetId={page.id} />}
      {editing && (
        <Group gap="xs" wrap="nowrap" align="flex-start">
          <div style={{ flex: 1 }}>
            <PeoplePicker
              withGroups
              placeholder={t('share.addPlaceholder')}
              exclude={shown.map((g) => (g.subject.kind === 'everyone' ? '' : g.subject.id))}
              onPick={(pick) => edit.set(grantOf(pick))}
            />
          </div>
          {!hasEveryone && (
            <Tooltip label={t('share.everyone')}>
              <ActionIcon
                size={36}
                variant="default"
                aria-label={t('share.everyone')}
                onClick={() => edit.set({ subject: { kind: 'everyone' }, role: 'view', name: t('share.everyone') })}
              >
                <Globe size={16} />
              </ActionIcon>
            </Tooltip>
          )}
        </Group>
      )}

      <div>
        <h3 className="tp-label" style={{ marginBottom: 6 }}>
          {t('share.effective')}
        </h3>
        {shown.length === 0 ? (
          <Text fz="sm" c="dimmed">
            {t('share.noGrants')}
          </Text>
        ) : (
          <ul className="tp-grant-list" data-testid="grant-list">
            {shown.map((grant) => (
              <GrantRow
                key={subjectKey(grant.subject)}
                grant={grant}
                editable={editing}
                changed={changes?.changed.has(subjectKey(grant.subject))}
                onRole={(role) => edit.set({ ...grant, role })}
                onRemove={() => edit.remove(grant.subject)}
              />
            ))}
          </ul>
        )}
        {changes && <LosingAccess grants={changes.removed} />}
      </div>

      {canManage && !own && !draft && (
        <Alert variant="light" color="gray" icon={<Lock size={16} />}>
          <Text fz="sm" mb="xs">
            {t('share.restrictHint')}
          </Text>
          <Button size="xs" variant="light" onClick={edit.begin} data-testid="restrict">
            {t('share.restrict')}
          </Button>
        </Alert>
      )}
      {!canManage && (
        <Text fz="sm" c="dimmed">
          {t('share.yourRole', { role: t(`share.roles.${page.role}`) })} · {t('share.cannotManage')}
        </Text>
      )}

      {warnings && (warnings.removesOwnFull || warnings.noFull || (warnings.everyone && dirty)) && (
        <Stack gap={6}>
          {warnings.removesOwnFull && <Warning text={t('share.warningSelf')} strong />}
          {warnings.noFull && <Warning text={t('share.warningNoFull')} strong />}
          {warnings.everyone && dirty && <Warning text={t('share.warningEveryone')} />}
        </Stack>
      )}
      {dirty && page.kind === 'page' && (
        <Text fz="xs" c="dimmed">
          {t('share.warningAffectsChildren')}
        </Text>
      )}

      <PublishingInfo page={page} />

      <Group justify="space-between" mt="xs">
        <Button
          variant="subtle"
          color="gray"
          leftSection={<Link2 size={15} />}
          onClick={() =>
            copyText(absolutePageUrl(page.id, page.title)).then(
              () => notifications.show({ message: t('tree.linkCopied'), autoClose: 2000 }),
              notifyError,
            )
          }
        >
          {t('share.copyLink')}
        </Button>
        {editing && (
          <Group gap="xs">
            <Button variant="default" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button onClick={() => void save()} loading={saving} disabled={!dirty} data-testid="share-save">
              {t('common.save')}
            </Button>
          </Group>
        )}
      </Group>
    </Stack>
  )
}

/** A new entry in the list of permissions, with the weakest role. */
export const grantOf = (pick: Pick): GrantWithName =>
  pick.kind === 'user'
    ? { subject: { kind: 'user', id: pick.user.id }, role: 'view', name: pick.user.name }
    : { subject: { kind: 'group', id: pick.group.id }, role: 'view', name: pick.group.name }

/** Others have saved permissions while this person was changing them. */
export function Overtaken({ draft, targetId }: { draft: GrantDraft; targetId: string }) {
  const { t } = useTranslation()
  if (!draft.overtaken) return null
  // Not the ones that the person has added again.
  const lost = (draft.dropped ?? []).filter(
    (one) => !draft.grants.some((g) => subjectKey(g.subject) === subjectKey(one.subject)),
  )
  const text = isChanged(draft, targetId) ? 'share.changedMeanwhile' : 'share.changedMeanwhileOnly'
  return <ChangedMeanwhile text={t(text)} lost={lost.map((grant) => nameOf(grant, t))} />
}

const nameOf = (grant: GrantWithName, t: TFunction) =>
  grant.subject.kind === 'everyone' ? t('share.everyone') : grant.name

/** Who would lose access with the next save. They are no longer in the list, so it is said below it. */
export function LosingAccess({ grants }: { grants: GrantWithName[] }) {
  const { t } = useTranslation()
  if (grants.length === 0) return null
  const names = grants.map((grant) => nameOf(grant, t))
  return (
    <Text fz="xs" c="dimmed" mt={6} data-testid="losing-access">
      {t('share.losingAccess', { names: names.join(', ') })}
    </Text>
  )
}

function Warning({ text, strong = false }: { text: string; strong?: boolean }) {
  return (
    <Alert variant="light" color={strong ? 'red' : 'yellow'} icon={<AlertTriangle size={16} />} py={8} role="alert">
      <Text fz="sm">{text}</Text>
    </Alert>
  )
}

export function GrantRow({
  grant,
  editable,
  changed = false,
  onRole,
  onRemove,
}: {
  grant: GrantWithName
  editable: boolean
  /** New or with another role than the saved one. */
  changed?: boolean
  onRole(role: Role): void
  onRemove(): void
}) {
  const { t } = useTranslation()
  const kind = grant.subject.kind
  const label = nameOf(grant, t)
  return (
    <li className="tp-grant-row" data-testid="grant-row" data-name={label} data-changed={changed || undefined}>
      {grant.subject.kind === 'user' ? (
        <PersonAvatar user={{ id: grant.subject.id, name: label }} size={28} />
      ) : (
        <Avatar size={28} radius="xl" color="gray">
          {kind === 'everyone' ? <Globe size={15} /> : <Users size={15} />}
        </Avatar>
      )}
      <div className="tp-grant-name">
        <Text fz="sm" lineClamp={2}>
          {label}
        </Text>
        <Text fz="xs" c="dimmed">
          {[
            kind === 'group' ? t('share.group') : kind === 'user' ? t('share.person') : null,
            changed ? t('share.notSaved') : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </Text>
      </div>
      {editable ? (
        <>
          <Select
            size="xs"
            w={{ base: 140, xs: 160 }}
            aria-label={`${t('share.role')}: ${label}`}
            value={grant.role}
            allowDeselect={false}
            onChange={(value) => value && onRole(value as Role)}
            data={ROLE_ORDER.map((r) => ({ value: r, label: t(`share.roles.${r}`) }))}
            renderOption={({ option }) => (
              <div>
                <Text fz="sm">{option.label}</Text>
                <Text fz="xs" c="dimmed">
                  {t(`share.roleHints.${option.value}`)}
                </Text>
              </div>
            )}
            comboboxProps={{ withinPortal: true, width: 220, position: 'bottom-end' }}
          />
          <ActionIcon variant="subtle" color="gray" aria-label={`${t('common.remove')}: ${label}`} onClick={onRemove}>
            <X size={15} />
          </ActionIcon>
        </>
      ) : (
        <Text fz="sm" c="dimmed">
          {t(`share.roles.${grant.role}`)}
        </Text>
      )}
    </li>
  )
}
