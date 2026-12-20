import { type FrimousseEmojiData, loadFrimousseData, searchEmojis } from '@blocknote/core/emoji-data'
import { Loader, ScrollArea, SimpleGrid, TextInput, UnstyledButton } from '@mantine/core'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

const cache = new Map<string, Promise<FrimousseEmojiData>>()
const load = (locale: string) => {
  let data = cache.get(locale)
  if (!data) {
    data = loadFrimousseData(locale)
    cache.set(locale, data)
  }
  return data
}

/** A small searchable emoji grid. The data is bundled with BlockNote and loaded only when the picker opens. */
export function EmojiPicker({ onPick }: { onPick: (emoji: string) => void }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language === 'de' ? 'de' : 'en'
  const [data, setData] = useState<FrimousseEmojiData | null>(null)
  const [query, setQuery] = useState('')
  useEffect(() => {
    let alive = true
    void load(locale).then((loaded) => alive && setData(loaded))
    return () => {
      alive = false
    }
  }, [locale])
  const emojis = useMemo(() => {
    if (!data) return []
    const list = query.trim() ? searchEmojis(data.emojis, query, locale) : data.emojis
    return list.slice(0, 240)
  }, [data, query, locale])
  return (
    <div className="tp-emoji-picker">
      <TextInput
        size="xs"
        placeholder={t('editor.blocks.emoji.search')}
        aria-label={t('editor.blocks.emoji.search')}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        data-autofocus
        data-testid="emoji-search"
        mb={6}
      />
      {data ? (
        <ScrollArea.Autosize mah={220} type="auto">
          <SimpleGrid cols={8} spacing={2} verticalSpacing={2}>
            {emojis.map((emoji) => (
              <UnstyledButton
                key={emoji.emoji}
                className="tp-emoji-option"
                aria-label={emoji.label}
                title={emoji.label}
                onClick={() => onPick(emoji.emoji)}
              >
                {emoji.emoji}
              </UnstyledButton>
            ))}
          </SimpleGrid>
          {emojis.length === 0 ? <div className="tp-muted-small">{t('editor.blocks.emoji.none')}</div> : null}
        </ScrollArea.Autosize>
      ) : (
        <Loader size="xs" />
      )}
    </div>
  )
}
