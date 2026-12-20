import { ActionIcon, Button, Group, Select, Stack, Table, Text, Textarea, TextInput } from '@mantine/core'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SaveGrants, Space } from '@twigpage/schema/api'
import { Globe, Pencil, ShieldCheck, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { api } from '../api/client.ts'
import { keys, queries } from '../api/queries.ts'
import { useWhileOpen } from '../lib/gone.ts'
import { IconAction } from '../lib/IconAction.tsx'
import { IconPicker } from '../lib/IconPicker.tsx'
import { ListTable } from '../lib/ListTable.tsx'
import { notifyNotSaved } from '../lib/LostText.tsx'
import { Modal } from '../lib/Modal.tsx'
import { notifyError, notifySuccess } from '../lib/notify.ts'
import { PeoplePicker } from '../lib/PeoplePicker.tsx'
import { changedFields } from '../lib/rebase.ts'
import { useFormDraft } from '../lib/useFormDraft.ts'
import { grantChanges, isChanged, subjectKey } from '../share/grants.ts'
import { GrantRow, grantOf, LosingAccess, Overtaken } from '../share/ShareDialog.tsx'
import { useGrantDraft } from '../share/useGrantDraft.ts'
import { PanelHeader } from '../shell/SectionLayout.tsx'
import { ConfirmName } from './ConfirmName.tsx'
import { QueryState } from './common.tsx'
import { DeletedSpaces } from './DeletedSpaces.tsx'

const LANGUAGES = ['simple', 'english', 'german'] as const

export function Spaces() {
  const { t } = useTranslation()
  const [params, setParams] = useSearchParams()
  const spaces = useQuery(queries.spaces())
  const [editing, setEditing] = useState<Space | 'new' | null>(params.get('new') ? 'new' : null)
  const [permissions, setPermissions] = useState<Space | null>(null)
  useEffect(() => {
    if (params.get('new')) setParams({}, { replace: true })
  }, [params, setParams])

  const [deleting, setDeleting] = useState<Space | null>(null)

  return (
    <Stack gap="lg">
      <PanelHeader
        title={t('admin.spaces')}
        actions={
          <Button onClick={() => setEditing('new')} data-testid="new-space">
            {t('nav.newSpace')}
          </Button>
        }
      />
      <QueryState query={spaces} empty={t('nav.noSpaces')} isEmpty={(list) => list.length === 0}>
        {(list) => (
          <ListTable>
            {list.map((space) => (
              <Table.Tr key={space.id} data-testid="admin-space">
                <Table.Td>
                  <Group gap="sm" wrap="nowrap">
                    <Text fz={20} w={28} ta="center" aria-hidden>
                      {space.icon ?? '📁'}
                    </Text>
                    <div style={{ minWidth: 0 }}>
                      <Text fz="sm" fw={500}>
                        {space.name}
                      </Text>
                      {space.description && (
                        <Text fz="xs" c="dimmed" lineClamp={1}>
                          {space.description}
                        </Text>
                      )}
                    </div>
                  </Group>
                </Table.Td>
                <Table.Td ta="right">
                  <Group gap={4} justify="flex-end" wrap="nowrap">
                    <Button
                      size="compact-sm"
                      variant="subtle"
                      leftSection={<ShieldCheck size={14} />}
                      onClick={() => setPermissions(space)}
                    >
                      {t('admin.spacePermissions')}
                    </Button>
                    <IconAction
                      icon={Pencil}
                      label={t('common.edit')}
                      of={space.name}
                      onClick={() => setEditing(space)}
                    />
                    <IconAction
                      icon={Trash2}
                      label={t('admin.deleteSpace')}
                      of={space.name}
                      danger
                      onClick={() => setDeleting(space)}
                    />
                  </Group>
                </Table.Td>
              </Table.Tr>
            ))}
          </ListTable>
        )}
      </QueryState>
      <DeletedSpaces />
      <Modal
        opened={editing !== null}
        onClose={() => setEditing(null)}
        title={editing === 'new' ? t('nav.newSpace') : t('admin.editSpace')}
      >
        {editing !== null && (
          <SpaceForm space={editing === 'new' ? null : editing} onKeep={setEditing} onClose={() => setEditing(null)} />
        )}
      </Modal>
      <Modal
        opened={Boolean(permissions)}
        onClose={() => setPermissions(null)}
        title={permissions ? `${permissions.name} · ${t('admin.spacePermissions')}` : ''}
        size={540}
      >
        {permissions && <SpacePermissions space={permissions} onClose={() => setPermissions(null)} />}
      </Modal>
      <Modal opened={Boolean(deleting)} onClose={() => setDeleting(null)} title={t('admin.deleteSpace')}>
        {deleting && <DeleteSpace space={deleting} onClose={() => setDeleting(null)} />}
      </Modal>
    </Stack>
  )
}

const spaceFields = (space: Space | null) => ({
  name: space?.name ?? '',
  icon: space?.icon ?? null,
  description: space?.description ?? '',
  language: space?.language ?? 'simple',
})

function SpaceForm({
  space,
  onKeep,
  onClose,
}: {
  space: Space | null
  /** The dialog goes on with this state of the space, because there are changes that are not saved. */
  onKeep(space: Space): void
  onClose(): void
}) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const { base, form, set, saved, open } = useFormDraft(() => spaceFields(space))
  const { name, icon, description, language } = form
  const [iconOpen, setIconOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    const body = { name: name.trim(), icon, description: description.trim() || null, language }
    try {
      const result = space
        ? await api.updateSpace(space.id, changedFields({ ...base, description: base.description || null }, body))
        : await api.createSpace(body)
      void client.invalidateQueries({ queryKey: keys.spaces() })
      const complete = saved(form, spaceFields(result))
      notifySuccess(t(complete ? 'admin.updated' : 'common.savedNotAll'))
      if (!open.current) return
      if (complete) onClose()
      else onKeep(result)
    } catch (error) {
      if (open.current) notifyError(error)
      else notifyNotSaved(body.name, error, description === base.description ? undefined : description)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={submit}>
      <Stack>
        <Group align="flex-end" gap="xs" wrap="nowrap">
          <IconPicker
            opened={iconOpen}
            onChange={setIconOpen}
            onPick={(picked) => set({ icon: picked })}
            hasIcon={Boolean(icon)}
          >
            <ActionIcon
              size={36}
              variant="default"
              aria-label={t('tree.changeIcon')}
              onClick={() => setIconOpen((o) => !o)}
            >
              <span style={{ fontSize: 18 }}>{icon ?? '📁'}</span>
            </ActionIcon>
          </IconPicker>
          <TextInput
            data-autofocus
            flex={1}
            label={t('admin.spaceName')}
            value={name}
            required
            maxLength={200}
            onChange={(e) => set({ name: e.currentTarget.value })}
            data-testid="space-name"
          />
        </Group>
        <Textarea
          label={t('admin.spaceDescription')}
          value={description}
          autosize
          minRows={2}
          maxLength={2000}
          onChange={(e) => set({ description: e.currentTarget.value })}
        />
        <Select
          label={t('admin.spaceLanguage')}
          value={language}
          allowDeselect={false}
          onChange={(v) => v && set({ language: v })}
          data={LANGUAGES.map((l) => ({ value: l, label: t(`admin.spaceLanguages.${l}`) }))}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" loading={busy} disabled={!name.trim()} data-testid="save-space">
            {t('common.save')}
          </Button>
        </Group>
      </Stack>
    </form>
  )
}

function SpacePermissions({ space, onClose }: { space: Space; onClose(): void }) {
  const { t } = useTranslation()
  const close = useWhileOpen(onClose)
  const client = useQueryClient()
  const access = useQuery({ queryKey: keys.spaceAccess(space.id), queryFn: () => api.spaceAccess(space.id) })
  const send = async (body: SaveGrants) => {
    const saved = await api.saveSpaceGrants(space.id, body)
    client.setQueryData(keys.spaceAccess(space.id), saved)
    void client.invalidateQueries({ queryKey: keys.spaceAccess(space.id) })
    void client.invalidateQueries({ queryKey: keys.spaces() })
    return saved
  }
  const { draft, saving, ...edit } = useGrantDraft(space.id, access, send, space.name)
  const save = async () => {
    if (!(await edit.save())) return
    notifySuccess(t('share.saved'))
    close()
  }
  const grants = draft?.grants ?? access.data?.grants ?? []
  const changes = grantChanges(draft?.base.grants ?? grants, grants)
  return (
    <QueryState query={access} empty="" isEmpty={() => false}>
      {() => (
        <Stack data-testid="space-permissions">
          {draft && <Overtaken draft={draft} targetId={space.id} />}
          <Group gap="xs" wrap="nowrap">
            <div style={{ flex: 1 }}>
              <PeoplePicker
                withGroups
                placeholder={t('share.addPlaceholder')}
                exclude={grants.map((g) => (g.subject.kind === 'everyone' ? '' : g.subject.id))}
                onPick={(pick) => edit.set(grantOf(pick))}
              />
            </div>
            <ActionIcon
              size={36}
              variant="default"
              aria-label={t('share.everyone')}
              onClick={() => edit.set({ subject: { kind: 'everyone' }, role: 'view', name: t('share.everyone') })}
            >
              <Globe size={16} />
            </ActionIcon>
          </Group>
          {grants.length === 0 ? (
            <Text c="dimmed" fz="sm">
              {t('share.noGrants')}
            </Text>
          ) : (
            <ul className="tp-grant-list">
              {grants.map((grant) => (
                <GrantRow
                  key={subjectKey(grant.subject)}
                  grant={grant}
                  editable
                  changed={changes.changed.has(subjectKey(grant.subject))}
                  onRole={(role) => edit.set({ ...grant, role })}
                  onRemove={() => edit.remove(grant.subject)}
                />
              ))}
            </ul>
          )}
          <LosingAccess grants={changes.removed} />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button loading={saving} disabled={!draft || !isChanged(draft, space.id)} onClick={() => void save()}>
              {t('common.save')}
            </Button>
          </Group>
        </Stack>
      )}
    </QueryState>
  )
}

function DeleteSpace({ space, onClose }: { space: Space; onClose(): void }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const remove = async (typed: string) => {
    try {
      await api.deleteSpace(space.id, typed)
      notifySuccess(t('admin.spaceDeleted', { name: space.name }))
      return true
    } catch (error) {
      notifyError(error)
      return false
    } finally {
      void client.invalidateQueries({ queryKey: keys.spaces() })
    }
  }
  return (
    <ConfirmName
      id={space.id}
      name={space.name}
      message={t('admin.deleteSpaceConfirm', { name: space.name })}
      action={t('admin.deleteSpace')}
      run={remove}
      onClose={onClose}
    />
  )
}
