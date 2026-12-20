import { Combobox, ScrollArea, UnstyledButton, useCombobox } from '@mantine/core'
import { ChevronDown } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { languageName, searchLanguages } from './languages.ts'

export function LanguagePicker({
  value,
  disabled,
  onChange,
}: {
  value: string
  disabled: boolean
  onChange: (id: string) => void
}) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const combobox = useCombobox({
    onDropdownClose: () => {
      combobox.resetSelectedOption()
      setQuery('')
    },
    onDropdownOpen: () => combobox.focusSearchInput(),
  })
  const options = useMemo(() => searchLanguages(query), [query])
  return (
    <Combobox
      store={combobox}
      width={220}
      position="bottom-start"
      withinPortal
      onOptionSubmit={(id) => {
        onChange(id)
        combobox.closeDropdown()
      }}
    >
      <Combobox.Target>
        <UnstyledButton
          className="tp-code-language"
          disabled={disabled}
          onClick={() => combobox.toggleDropdown()}
          aria-label={t('editor.blocks.code.language', { language: languageName(value) })}
          data-testid="code-language"
        >
          {languageName(value)}
          {disabled ? null : <ChevronDown size={12} />}
        </UnstyledButton>
      </Combobox.Target>
      <Combobox.Dropdown>
        <Combobox.Search
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value)
            combobox.updateSelectedOptionIndex()
          }}
          placeholder={t('editor.blocks.code.searchLanguage')}
          aria-label={t('editor.blocks.code.searchLanguage')}
          data-testid="code-language-search"
        />
        <Combobox.Options>
          <ScrollArea.Autosize mah={240} type="auto">
            {options.length === 0 ? (
              <Combobox.Empty>{t('editor.blocks.code.noLanguage')}</Combobox.Empty>
            ) : (
              options.map((option) => (
                <Combobox.Option value={option.id} key={option.id} active={option.id === value}>
                  {option.name}
                </Combobox.Option>
              ))
            )}
          </ScrollArea.Autosize>
        </Combobox.Options>
      </Combobox.Dropdown>
    </Combobox>
  )
}
