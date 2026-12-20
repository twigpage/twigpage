import { ActionIcon, Avatar, Badge, Group, Menu, Stack, Table, Text, TextInput } from '@mantine/core'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { AdminUser } from '@twigpage/schema/api'
import { LogOut, MoreHorizontal, Search, Shield, ShieldOff, UserCheck, UserX } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { keys } from '../api/queries.ts'
import { useCurrentUser } from '../app/current-user.ts'
import { ListTable } from '../lib/ListTable.tsx'
import { notifyError, notifySuccess } from '../lib/notify.ts'
import { useTime } from '../lib/time.ts'
import { useDebounced } from '../lib/useDebounced.ts'
import { PanelHeader } from '../shell/SectionLayout.tsx'
import { QueryState } from './common.tsx'

export function UsersPanel() {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const q = useDebounced(query.trim(), 250)
  const users = useQuery({ queryKey: keys.admin('users', q), queryFn: () => api.admin.users(q || undefined) })
  return (
    <Stack gap="lg">
      <PanelHeader title={t('admin.users')} />
      <TextInput
        leftSection={<Search size={15} />}
        placeholder={t('admin.searchUsers')}
        aria-label={t('admin.searchUsers')}
        value={query}
        onChange={(e) => setQuery(e.currentTarget.value)}
        maw={360}
      />
      <QueryState
        query={users}
        empty={t('admin.noUsers')}
        isEmpty={(list) => list.filter((u) => u.kind === 'person').length === 0}
      >
        {(list) => (
          <ListTable beside head={[t('common.name'), t('admin.lastSeen'), null]}>
            {list
              .filter((u) => u.kind === 'person')
              .map((user) => (
                <UserRow key={user.id} user={user} />
              ))}
          </ListTable>
        )}
      </QueryState>
    </Stack>
  )
}

function UserRow({ user }: { user: AdminUser }) {
  const { t } = useTranslation()
  const time = useTime()
  const me = useCurrentUser()
  const client = useQueryClient()
  const change = async (body: { isAdmin?: boolean; disabled?: boolean }) => {
    try {
      await api.admin.updateUser(user.id, body)
      notifySuccess(t('admin.updated'))
    } catch (error) {
      notifyError(error)
    } finally {
      void client.invalidateQueries({ queryKey: keys.admin('users') })
    }
  }
  return (
    <Table.Tr data-testid="admin-user" data-name={user.name}>
      <Table.Td>
        <Group gap="sm" wrap="nowrap">
          <Avatar src={user.avatarUrl} size={30} radius="xl" name={user.name} color="initials" />
          <div style={{ minWidth: 0 }}>
            <Group gap={6} wrap="nowrap">
              <Text fz="sm" fw={500} c={user.disabled ? 'dimmed' : undefined}>
                {user.name}
              </Text>
              {user.isAdmin && (
                <Badge variant="light" size="sm" radius="sm" tt="none" flex="none">
                  {t('admin.isAdmin')}
                </Badge>
              )}
              {user.disabled && (
                <Badge variant="light" color="gray" size="sm" radius="sm" tt="none" flex="none">
                  {t('admin.userDisabled')}
                </Badge>
              )}
            </Group>
            <Text fz="xs" c="dimmed">
              {user.email ?? ''}
            </Text>
          </div>
        </Group>
      </Table.Td>
      <Table.Td data-label={t('admin.lastSeen')}>
        <Text fz="sm" c="dimmed" style={{ whiteSpace: 'nowrap' }}>
          {user.lastSeenAt ? time.relative(user.lastSeenAt) : t('common.never')}
        </Text>
      </Table.Td>
      <Table.Td ta="right">
        <Menu position="bottom-end" width={240}>
          <Menu.Target>
            <ActionIcon variant="subtle" color="gray" aria-label={`${t('common.actions')}: ${user.name}`}>
              <MoreHorizontal size={16} />
            </ActionIcon>
          </Menu.Target>
          <Menu.Dropdown>
            <Menu.Item
              leftSection={user.isAdmin ? <ShieldOff size={15} /> : <Shield size={15} />}
              disabled={user.id === me.user.id}
              onClick={() => void change({ isAdmin: !user.isAdmin })}
            >
              {user.isAdmin ? t('admin.removeAdmin') : t('admin.makeAdmin')}
            </Menu.Item>
            <Menu.Item
              leftSection={user.disabled ? <UserCheck size={15} /> : <UserX size={15} />}
              disabled={user.id === me.user.id}
              color={user.disabled ? undefined : 'red'}
              onClick={() => void change({ disabled: !user.disabled })}
            >
              {user.disabled ? t('admin.enable') : t('admin.disable')}
            </Menu.Item>
            <Menu.Item
              leftSection={<LogOut size={15} />}
              onClick={() =>
                api.admin.endSessions(user.id).then(() => notifySuccess(t('admin.sessionsEnded')), notifyError)
              }
            >
              {t('admin.endSessions')}
            </Menu.Item>
          </Menu.Dropdown>
        </Menu>
      </Table.Td>
    </Table.Tr>
  )
}
