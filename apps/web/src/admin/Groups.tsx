import { Avatar, Badge, Button, Group, Stack, Table, Text, TextInput } from '@mantine/core'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Group as GroupType } from '@twigpage/schema/api'
import { Pencil, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { keys } from '../api/queries.ts'
import { modalsConfirm } from '../lib/confirm.tsx'
import { IconAction } from '../lib/IconAction.tsx'
import { ListTable } from '../lib/ListTable.tsx'
import { notifyNotSaved } from '../lib/LostText.tsx'
import { Modal } from '../lib/Modal.tsx'
import { notifyError, notifySuccess } from '../lib/notify.ts'
import { PeoplePicker } from '../lib/PeoplePicker.tsx'
import { changedFields } from '../lib/rebase.ts'
import { useFormDraft } from '../lib/useFormDraft.ts'
import { PanelHeader } from '../shell/SectionLayout.tsx'
import { QueryState } from './common.tsx'

export function Groups() {
  const { t } = useTranslation()
  const client = useQueryClient()
  const groups = useQuery({ queryKey: keys.admin('groups'), queryFn: api.admin.groups })
  const [editing, setEditing] = useState<GroupType | 'new' | null>(null)
  const [members, setMembers] = useState<GroupType | null>(null)
  const remove = (group: GroupType) =>
    modalsConfirm({
      title: t('admin.deleteGroup'),
      message: t('admin.deleteGroupConfirm', { name: group.name }),
      confirmLabel: t('common.delete'),
      danger: true,
      onConfirm: async () => {
        try {
          await api.admin.deleteGroup(group.id)
          void client.invalidateQueries({ queryKey: keys.admin('groups') })
        } catch (error) {
          notifyError(error)
        }
      },
    })
  return (
    <Stack gap="lg">
      <PanelHeader
        title={t('admin.groups')}
        actions={
          <Button onClick={() => setEditing('new')} data-testid="new-group">
            {t('admin.newGroup')}
          </Button>
        }
      />
      <QueryState query={groups} empty={t('admin.noGroups')} isEmpty={(list) => list.length === 0}>
        {(list) => (
          <ListTable beside head={[t('common.name'), t('admin.members'), null]}>
            {list.map((group) => (
              <Table.Tr key={group.id} data-testid="admin-group">
                <Table.Td>
                  <Text fz="sm" fw={500}>
                    {group.name}
                  </Text>
                  {group.externalId && (
                    <Text fz="xs" c="dimmed" ff="monospace">
                      {group.externalId}
                    </Text>
                  )}
                </Table.Td>
                <Table.Td>
                  <Button size="compact-sm" variant="subtle" onClick={() => setMembers(group)}>
                    {t('admin.memberCount', { count: group.memberCount })}
                  </Button>
                </Table.Td>
                <Table.Td ta="right">
                  <Group gap={4} justify="flex-end" wrap="nowrap">
                    <IconAction
                      icon={Pencil}
                      label={t('common.edit')}
                      of={group.name}
                      onClick={() => setEditing(group)}
                    />
                    <IconAction
                      icon={Trash2}
                      label={t('common.delete')}
                      of={group.name}
                      danger
                      onClick={() => remove(group)}
                    />
                  </Group>
                </Table.Td>
              </Table.Tr>
            ))}
          </ListTable>
        )}
      </QueryState>
      <GroupForm group={editing} onKeep={setEditing} onClose={() => setEditing(null)} />
      <Members group={members} onClose={() => setMembers(null)} />
    </Stack>
  )
}

function GroupForm({
  group,
  onKeep,
  onClose,
}: {
  group: GroupType | 'new' | null
  onKeep(group: GroupType): void
  onClose(): void
}) {
  const { t } = useTranslation()
  return (
    <Modal
      opened={group !== null}
      onClose={onClose}
      title={group === 'new' ? t('admin.newGroup') : t('admin.editGroup')}
    >
      {group !== null && <GroupFields group={group === 'new' ? null : group} onKeep={onKeep} onClose={onClose} />}
    </Modal>
  )
}

const groupFields = (group: GroupType | null) => ({ name: group?.name ?? '', externalId: group?.externalId ?? '' })

function GroupFields({
  group,
  onKeep,
  onClose,
}: {
  group: GroupType | null
  /** The dialog goes on with this state of the group, because there are changes that are not saved. */
  onKeep(group: GroupType): void
  onClose(): void
}) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const { base, form, set, saved, open } = useFormDraft(() => groupFields(group))
  const { name, externalId } = form
  const [busy, setBusy] = useState(false)
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    const body = { name: name.trim(), externalId: externalId.trim() || null }
    try {
      const result = group
        ? await api.admin.updateGroup(group.id, changedFields({ ...base, externalId: base.externalId || null }, body))
        : await api.admin.createGroup(body)
      void client.invalidateQueries({ queryKey: keys.admin('groups') })
      const complete = saved(form, groupFields(result))
      notifySuccess(t(complete ? 'admin.updated' : 'common.savedNotAll'))
      if (!open.current) return
      if (complete) onClose()
      else onKeep(result)
    } catch (error) {
      if (open.current) notifyError(error)
      else notifyNotSaved(body.name, error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={submit}>
      <Stack>
        <TextInput
          data-autofocus
          label={t('admin.groupName')}
          value={name}
          required
          onChange={(e) => set({ name: e.currentTarget.value })}
        />
        <TextInput
          label={t('admin.externalId')}
          description={t('admin.externalIdHint')}
          value={externalId}
          onChange={(e) => set({ externalId: e.currentTarget.value })}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" loading={busy} disabled={!name.trim()}>
            {t('common.save')}
          </Button>
        </Group>
      </Stack>
    </form>
  )
}

function Members({ group, onClose }: { group: GroupType | null; onClose(): void }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const members = useQuery({
    queryKey: keys.admin('groups', group?.id ?? '', 'members'),
    queryFn: () => api.admin.groupMembers(group!.id),
    enabled: Boolean(group),
  })
  const refresh = () => {
    void client.invalidateQueries({ queryKey: keys.admin('groups') })
  }
  return (
    <Modal opened={Boolean(group)} onClose={onClose} title={group ? `${group.name} · ${t('admin.members')}` : ''}>
      {group && (
        <Stack>
          <PeoplePicker
            placeholder={t('admin.addMember')}
            exclude={members.data?.map((m) => m.user.id) ?? []}
            onPick={(pick) =>
              pick.kind === 'user' && api.admin.addGroupMember(group.id, pick.user.id).then(refresh, notifyError)
            }
          />
          <QueryState query={members} empty={t('common.none')} isEmpty={(list) => list.length === 0}>
            {(list) => (
              <ul className="tp-grant-list">
                {list.map((m) => (
                  <li key={m.user.id} className="tp-grant-row">
                    <Avatar src={m.user.avatarUrl} size={28} radius="xl" name={m.user.name} color="initials" />
                    <div className="tp-grant-name">
                      <Text fz="sm">{m.user.name}</Text>
                    </div>
                    {m.source === 'provider' ? (
                      <Badge variant="light" color="gray" size="sm" tt="none">
                        {t('admin.fromProvider')}
                      </Badge>
                    ) : (
                      <IconAction
                        icon={X}
                        label={t('common.remove')}
                        of={m.user.name}
                        onClick={() => api.admin.removeGroupMember(group.id, m.user.id).then(refresh, notifyError)}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}
          </QueryState>
        </Stack>
      )}
    </Modal>
  )
}
