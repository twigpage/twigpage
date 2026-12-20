import { Button, Group, Loader, Popover, ScrollArea, Text, TextInput } from '@mantine/core'
import { Search, Shuffle, Trash2 } from 'lucide-react'
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { EMOJI_GROUPS, type EmojiEntry, loadEmoji, searchEmoji } from './emoji.ts'

const COLUMNS = 9

interface Props {
  /** The element that opens the picker. */
  children: ReactElement
  opened: boolean
  onChange(opened: boolean): void
  onPick(icon: string | null): void
  hasIcon: boolean
}

export function IconPicker({ children, opened, onChange, onPick, hasIcon }: Props) {
  return (
    <Popover opened={opened} onChange={onChange} position="bottom-start" shadow="md" width={352} trapFocus>
      <Popover.Target>{children}</Popover.Target>
      <Popover.Dropdown p="xs">
        {opened && (
          <EmojiGrid
            hasIcon={hasIcon}
            onPick={(icon) => {
              onPick(icon)
              onChange(false)
            }}
          />
        )}
      </Popover.Dropdown>
    </Popover>
  )
}

function EmojiGrid({ onPick, hasIcon }: { onPick(icon: string | null): void; hasIcon: boolean }) {
  const { t, i18n } = useTranslation()
  const [all, setAll] = useState<EmojiEntry[] | null>(null)
  const [query, setQuery] = useState('')
  const grid = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let active = true
    loadEmoji(i18n.language).then(
      (list) => active && setAll(list),
      (error: unknown) => console.error('Emoji data could not be loaded', error),
    )
    return () => {
      active = false
    }
  }, [i18n.language])

  const filtered = useMemo(() => (all ? searchEmoji(all, query) : []), [all, query])
  const sections = useMemo(
    () =>
      query
        ? [{ key: null, items: filtered }]
        : EMOJI_GROUPS.map((g) => ({ key: g.key, items: filtered.filter((e) => e.group === g.id) })),
    [filtered, query],
  )

  const onGridKey = (event: React.KeyboardEvent) => {
    const buttons = [...(grid.current?.querySelectorAll<HTMLButtonElement>('button[data-emoji]') ?? [])]
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (index < 0) return
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: COLUMNS, ArrowUp: -COLUMNS }[event.key]
    if (!step) return
    event.preventDefault()
    buttons[Math.max(0, Math.min(buttons.length - 1, index + step))]?.focus()
  }

  return (
    <div>
      <Group gap={6} mb={6} wrap="nowrap">
        <TextInput
          data-autofocus
          size="xs"
          flex={1}
          leftSection={<Search size={14} />}
          placeholder={t('icon.search')}
          aria-label={t('icon.search')}
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && filtered[0]) onPick(filtered[0].emoji)
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              grid.current?.querySelector<HTMLButtonElement>('button[data-emoji]')?.focus()
            }
          }}
        />
        <Button
          size="xs"
          variant="subtle"
          color="gray"
          px={8}
          aria-label={t('icon.random')}
          title={t('icon.random')}
          disabled={!all}
          onClick={() => all && onPick(all[Math.floor(Math.random() * Math.min(all.length, 1400))]!.emoji)}
        >
          <Shuffle size={14} />
        </Button>
        {hasIcon && (
          <Button
            size="xs"
            variant="subtle"
            color="gray"
            px={8}
            aria-label={t('icon.remove')}
            title={t('icon.remove')}
            onClick={() => onPick(null)}
          >
            <Trash2 size={14} />
          </Button>
        )}
      </Group>
      <ScrollArea h={300} type="auto" scrollbars="y" offsetScrollbars>
        {!all ? (
          <Group justify="center" h={280}>
            <Loader size="sm" type="dots" />
          </Group>
        ) : filtered.length === 0 ? (
          <Text c="dimmed" fz="sm" ta="center" py="xl">
            {t('icon.noResults')}
          </Text>
        ) : (
          // biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the buttons inside
          <div ref={grid} onKeyDown={onGridKey}>
            {sections.map(
              (section) =>
                section.items.length > 0 && (
                  <div key={section.key ?? 'results'}>
                    {section.key && <h3 className="tp-label tp-emoji-heading">{t(`icon.groups.${section.key}`)}</h3>}
                    <div className="tp-emoji-grid">
                      {section.items.map((e) => (
                        <button
                          key={e.emoji}
                          type="button"
                          className="tp-emoji"
                          data-emoji
                          title={e.label}
                          aria-label={e.label}
                          onClick={() => onPick(e.emoji)}
                        >
                          {e.emoji}
                        </button>
                      ))}
                    </div>
                  </div>
                ),
            )}
          </div>
        )}
      </ScrollArea>
    </div>
  )
}
