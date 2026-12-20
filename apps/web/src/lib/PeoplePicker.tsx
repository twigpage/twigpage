import { Avatar, Combobox, Group, Loader, Text, TextInput, useCombobox } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import type { PickerGroup, PickerUser } from '@twigpage/schema/api'
import { Search, Users } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { keys } from '../api/queries.ts'
import { useDebounced } from './useDebounced.ts'
import { useEnter } from './useEnter.ts'

export type Pick = { kind: 'user'; user: PickerUser } | { kind: 'group'; group: PickerGroup }

/** Search field for people and, optionally, groups. Used by sharing, verification and group membership. */
export function PeoplePicker({
  onPick,
  withGroups = false,
  exclude = [],
  placeholder,
}: {
  onPick(pick: Pick): void
  withGroups?: boolean
  exclude?: string[]
  placeholder: string
}) {
  const { t } = useTranslation()
  const combobox = useCombobox({ onDropdownClose: () => combobox.resetSelectedOption() })
  const [query, setQuery] = useState('')
  const q = useDebounced(query.trim(), 200)
  const users = useQuery({
    queryKey: keys.people(`u:${q}`),
    queryFn: ({ signal }) => api.users(q, signal),
    enabled: q.length > 0,
    staleTime: 30_000,
  })
  const groups = useQuery({
    queryKey: keys.people(`g:${q}`),
    queryFn: ({ signal }) => api.groups(q, signal),
    enabled: withGroups && q.length > 0,
    staleTime: 30_000,
  })
  const options: Pick[] = [
    ...(groups.data ?? []).map((group) => ({ kind: 'group' as const, group })),
    ...(users.data ?? []).map((user) => ({ kind: 'user' as const, user })),
  ].filter((o) => !exclude.includes(o.kind === 'user' ? o.user.id : o.group.id))
  const loading = users.isFetching || groups.isFetching
  const idOf = (o: Pick) => (o.kind === 'user' ? o.user.id : o.group.id)
  const pick = (o: Pick | undefined) => {
    if (!o) return
    onPick(o)
    setQuery('')
    combobox.closeDropdown()
  }
  const typed = query.trim()
  const ready = typed !== '' && q === typed && !users.isPending && (!withGroups || !groups.isPending)
  const enter = useEnter(typed, ready, () => pick(options[0]))
  // The first result is marked, so that everybody sees whom Enter takes.
  const first = ready && options[0] ? idOf(options[0]) : null
  const { selectFirstOption } = combobox
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when other results arrive
  useEffect(() => {
    if (first) selectFirstOption()
  }, [first, q])

  return (
    <Combobox store={combobox} withinPortal onOptionSubmit={(value) => pick(options.find((o) => idOf(o) === value))}>
      <Combobox.Target>
        <TextInput
          leftSection={loading ? <Loader size={14} /> : <Search size={15} />}
          placeholder={placeholder}
          aria-label={placeholder}
          value={query}
          data-testid="people-picker"
          onChange={(e) => {
            setQuery(e.currentTarget.value)
            combobox.openDropdown()
            // The list still shows the results of fewer letters. Enter waits for the new ones.
            combobox.resetSelectedOption()
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing || !typed) return
            if (combobox.getSelectedOptionIndex() !== -1) return
            e.preventDefault()
            enter.press()
          }}
          onFocus={() => query && combobox.openDropdown()}
          onBlur={() => combobox.closeDropdown()}
        />
      </Combobox.Target>
      <Combobox.Dropdown hidden={!q}>
        <Combobox.Options mah={260} style={{ overflowY: 'auto' }}>
          {options.length === 0 && !loading ? (
            <Combobox.Empty>{t('share.searchNoResults')}</Combobox.Empty>
          ) : (
            options.map((o) =>
              o.kind === 'user' ? (
                <Combobox.Option value={o.user.id} key={o.user.id}>
                  <Group gap="sm" wrap="nowrap">
                    <Avatar src={o.user.avatarUrl} size={24} radius="xl" name={o.user.name} color="initials" />
                    <Text fz="sm">{o.user.name}</Text>
                    {o.user.kind === 'service' && (
                      <Text fz="xs" c="dimmed">
                        {t('share.service')}
                      </Text>
                    )}
                  </Group>
                </Combobox.Option>
              ) : (
                <Combobox.Option value={o.group.id} key={o.group.id}>
                  <Group gap="sm" wrap="nowrap">
                    <Avatar size={24} radius="xl" color="gray">
                      <Users size={14} />
                    </Avatar>
                    <Text fz="sm">{o.group.name}</Text>
                    <Text fz="xs" c="dimmed">
                      {t('share.group')}
                    </Text>
                  </Group>
                </Combobox.Option>
              ),
            )
          )}
        </Combobox.Options>
      </Combobox.Dropdown>
    </Combobox>
  )
}
