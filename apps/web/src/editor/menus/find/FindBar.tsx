import { ActionIcon, Group, Paper, Text, TextInput, Tooltip } from '@mantine/core'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useEditorEnv } from '../../context.tsx'
import { setMenus, useMenus } from '../store.ts'
import { type FindState, findKey, revealCurrent, setFind, stepFind } from './findPlugin.ts'

/** Small search bar above the text. Enter jumps to the next match, Shift+Enter to the previous one. */
export function FindBar() {
  const { editor } = useEditorEnv()
  const open = useMenus(editor, (state) => state.findOpen)
  return open ? <FindBarOpen /> : null
}

function FindBarOpen() {
  const { editor } = useEditorEnv()
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [find, setFindState] = useState<FindState | undefined>()
  const view = editor.prosemirrorView

  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])

  useEffect(() => {
    const update = () => setFindState(view ? findKey.getState(view.state) : undefined)
    update()
    return editor.onChange(update) as (() => void) | undefined
  }, [editor, view])

  const run = (fn: () => void) => {
    if (!view) return
    fn()
    setFindState(findKey.getState(view.state))
    revealCurrent(view)
  }
  const close = () => {
    if (view) setFind(view, { query: '' })
    setMenus(editor, { findOpen: false })
    editor.focus()
  }
  const total = find?.matches.length ?? 0
  const position = total
    ? t('editor.menus.find.count', { current: (find?.current ?? 0) + 1, total })
    : t('editor.menus.find.none')

  return (
    <Paper className="tp-find-bar" shadow="md" withBorder p={4} data-testid="find-bar" role="search">
      <Group gap={4} wrap="nowrap">
        <TextInput
          ref={input}
          size="xs"
          leftSection={<Search size={14} />}
          placeholder={t('editor.menus.find.placeholder')}
          aria-label={t('editor.menus.find.placeholder')}
          value={query}
          onChange={(event) => {
            const value = event.currentTarget.value
            setQuery(value)
            run(() => view && setFind(view, { query: value, current: 0 }))
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              run(() => view && stepFind(view, event.shiftKey ? -1 : 1))
            } else if (event.key === 'Escape') {
              event.preventDefault()
              close()
            }
          }}
          data-testid="find-input"
          w={200}
        />
        <Text size="xs" c="dimmed" className="tp-find-count" aria-live="polite" data-testid="find-count">
          {query ? position : ''}
        </Text>
        <Tooltip label={t('editor.menus.find.previous')}>
          <ActionIcon
            variant="subtle"
            color="gray"
            size="sm"
            aria-label={t('editor.menus.find.previous')}
            disabled={!total}
            onClick={() => run(() => view && stepFind(view, -1))}
          >
            <ChevronUp size={16} />
          </ActionIcon>
        </Tooltip>
        <Tooltip label={t('editor.menus.find.next')}>
          <ActionIcon
            variant="subtle"
            color="gray"
            size="sm"
            aria-label={t('editor.menus.find.next')}
            disabled={!total}
            onClick={() => run(() => view && stepFind(view, 1))}
            data-testid="find-next"
          >
            <ChevronDown size={16} />
          </ActionIcon>
        </Tooltip>
        <Tooltip label={t('editor.menus.find.close')}>
          <ActionIcon
            variant="subtle"
            color="gray"
            size="sm"
            aria-label={t('editor.menus.find.close')}
            onClick={close}
            data-testid="find-close"
          >
            <X size={16} />
          </ActionIcon>
        </Tooltip>
      </Group>
    </Paper>
  )
}
