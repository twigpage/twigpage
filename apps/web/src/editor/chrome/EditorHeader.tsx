import { ActionIcon, Avatar, Group, Indicator, Menu, Text, Tooltip } from '@mantine/core'
import { AlertTriangle, Check, CloudOff, Eye, History, Loader2, MessageSquare, MoreHorizontal } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useTypedTitle } from '../../page/title-saver.ts'
import { TopBarPortal, useSetPageMenuExtras, useTopBarSlot } from '../../shell/top-bar-slot.tsx'
import type { PageConnection } from '../collab/connection.ts'
import { type PresentPerson, usePresence } from '../collab/presence.ts'
import { EditorEnvContext, useEditorEnv } from '../context.tsx'
import { EditorMenuItems } from '../menus/index.tsx'
import { useSaveIndicator } from './useSaveIndicator.ts'

/** The row above the document: save state, people on the page, comments, versions and more. */
export function EditorHeader({ connection }: { connection: PageConnection }) {
  const { t } = useTranslation()
  const env = useEditorEnv()
  const people = usePresence(connection, env.me.id)
  const [menuOpen, setMenuOpen] = useState(false)
  const setPageMenuExtras = useSetPageMenuExtras()
  // Inside a page, the editor's entries join the page's "more" menu; the page's menu closes itself on a click.
  useEffect(() => {
    if (!setPageMenuExtras) return
    setPageMenuExtras(
      <EditorEnvContext.Provider value={env}>
        <EditorMenuItems />
      </EditorEnvContext.Provider>,
    )
    return () => setPageMenuExtras(null)
  }, [setPageMenuExtras, env])
  const inTopBar = useTopBarSlot() !== null
  const toggle = (panel: 'comments' | 'versions') => env.openPanel(env.panel === panel ? null : panel)
  return (
    <TopBarPortal>
      <Group
        className={inTopBar ? 'tp-editor-header-slot' : 'tp-editor-header'}
        justify="flex-end"
        gap="xs"
        wrap="nowrap"
      >
        <SaveState connection={connection} pageId={env.pageId} />
        <PresenceAvatars people={people} />
        {env.canComment || env.page.openThreads > 0 ? (
          <Tooltip label={t('editor.header.comments')}>
            <Indicator disabled={env.page.openThreads === 0} label={env.page.openThreads} size={16} offset={4}>
              <ActionIcon
                variant={env.panel === 'comments' ? 'light' : 'subtle'}
                color="gray"
                aria-label={t('editor.header.comments')}
                aria-pressed={env.panel === 'comments'}
                onClick={() => toggle('comments')}
                data-testid="open-comments"
              >
                <MessageSquare size={18} />
              </ActionIcon>
            </Indicator>
          </Tooltip>
        ) : null}
        <Tooltip label={t('editor.header.versions')}>
          <ActionIcon
            variant={env.panel === 'versions' ? 'light' : 'subtle'}
            color="gray"
            aria-label={t('editor.header.versions')}
            aria-pressed={env.panel === 'versions'}
            onClick={() => toggle('versions')}
            data-testid="open-versions"
          >
            <History size={18} />
          </ActionIcon>
        </Tooltip>
        {setPageMenuExtras ? null : (
          <Menu opened={menuOpen} onChange={setMenuOpen} position="bottom-end" width={260}>
            <Menu.Target>
              <ActionIcon variant="subtle" color="gray" aria-label={t('editor.header.more')} data-testid="editor-more">
                <MoreHorizontal size={18} />
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown>
              <EditorMenuItems onDone={() => setMenuOpen(false)} />
            </Menu.Dropdown>
          </Menu>
        )}
      </Group>
    </TopBarPortal>
  )
}

function SaveState({ connection, pageId }: { connection: PageConnection; pageId: string }) {
  const { t } = useTranslation()
  const text = useSaveIndicator(connection)
  const title = useTypedTitle(pageId)
  // One sign for the whole page: it does not say "saved" while the title above the text is not.
  const indicator = !title || text !== 'saved' ? text : title.refused ? 'notSaved' : 'saving'
  const icon = {
    connecting: <Spinner />,
    saving: <Spinner />,
    saved: <Check size={14} />,
    offline: <CloudOff size={14} />,
    readOnly: <Eye size={14} />,
    notSaved: <AlertTriangle size={14} />,
    ended: null,
  }[indicator]
  if (indicator === 'ended') return null
  return (
    <Group gap={4} className="tp-save-state" data-testid="save-state" data-state={indicator} aria-live="polite">
      {icon}
      <Text size="xs" c="dimmed" className="tp-save-state-label">
        {t(`editor.status.${indicator}`)}
      </Text>
    </Group>
  )
}

/**
 * The animation is on an element around the icon: browsers turn a box without the main thread, but not an `<svg>`. With
 * that, every frame while saving would go through the whole page, also between two keys.
 */
function Spinner() {
  return (
    <span className="tp-save-spinner">
      <Loader2 size={14} />
    </span>
  )
}

const MAX_AVATARS = 4

export function PresenceAvatars({ people }: { people: PresentPerson[] }) {
  const { t } = useTranslation()
  if (people.length === 0) return null
  const shown = people.slice(0, MAX_AVATARS)
  const rest = people.slice(MAX_AVATARS)
  return (
    <Avatar.Group spacing="xs" data-testid="presence" aria-label={t('editor.header.present', { count: people.length })}>
      {shown.map((person) => (
        <Tooltip key={person.id} label={person.name}>
          <Avatar
            size={26}
            radius="xl"
            src={person.avatarUrl}
            alt={person.name}
            style={{ '--avatar-bg': person.color, border: `2px solid ${person.color}` }}
            color="white"
            variant="filled"
            styles={{ placeholder: { background: person.color, color: 'white' } }}
          >
            {initials(person.name)}
          </Avatar>
        </Tooltip>
      ))}
      {rest.length > 0 ? (
        <Tooltip label={rest.map((person) => person.name).join(', ')}>
          <Avatar size={26} radius="xl">
            +{rest.length}
          </Avatar>
        </Tooltip>
      ) : null}
    </Avatar.Group>
  )
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  const first = parts[0]!.charAt(0)
  const last = parts.length > 1 ? parts[parts.length - 1]!.charAt(0) : ''
  return (first + last).toUpperCase()
}
