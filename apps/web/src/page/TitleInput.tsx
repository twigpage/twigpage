import { Text, Textarea } from '@mantine/core'
import type { Page } from '@twigpage/schema/api'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router'
import { useShowsPage } from '../lib/unsent.ts'
import { useUpdatePage } from '../tree/actions.tsx'
import { isRefusal, saveTitle, typedTitle, typeTitle, useTypedTitle } from './title-saver.ts'

/**
 * Enter continues in the page body, like in a text document. Right after a page was created its editor may still be
 * loading; then the cursor moves as soon as it is there, unless the person has gone elsewhere in the meantime.
 */
function continueInBody(title: HTMLElement, attempts = 100) {
  const body = document.querySelector<HTMLElement>('.tp-page [contenteditable="true"]')
  if (body) body.focus()
  else if (attempts > 0)
    setTimeout(() => {
      if (document.activeElement === title) continueInBody(title, attempts - 1)
    }, 50)
}

/**
 * The page title. Saves while typing, a moment after the last key. Changes by others replace the shown title only
 * while this person is not typing in it, so nobody loses keystrokes. What is not saved yet stays in the field, also
 * after a failure and when the person comes back to the page.
 */
export function TitleInput({ page, readOnly }: { page: Page; readOnly: boolean }) {
  const { t } = useTranslation()
  const update = useUpdatePage()
  const location = useLocation()
  const typed = useTypedTitle(page.id)
  const [value, setValue] = useState(() => typedTitle(page.id)?.text ?? page.title)
  const [focused, setFocused] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  useShowsPage(page.id, page.title)

  useEffect(() => {
    if (!focused && !typed) setValue(page.title)
  }, [page.title, focused, typed])

  // A freshly created page starts with the cursor in its title.
  const focusTitle = (location.state as { focusTitle?: boolean } | null)?.focusTitle === true
  useEffect(() => {
    if (focusTitle && !readOnly) ref.current?.focus()
  }, [focusTitle, readOnly])

  const save = () => void saveTitle(page.id)
  // Leaving the page does not wait for the next pause in typing.
  useEffect(() => () => void saveTitle(page.id), [page.id])

  const onChange = (next: string) => {
    const title = next.replace(/\n/g, ' ')
    setValue(title)
    typeTitle(page.id, title, (text, key) =>
      update(page.id, { title: text }, { keepOn: (error) => !isRefusal(error), key }),
    )
  }

  const shown = typed?.text ?? value
  const field = (
    <Textarea
      ref={ref}
      variant="unstyled"
      autosize
      minRows={1}
      className="tp-title-input"
      wrapperProps={{ 'data-title': shown || t('common.untitled') }}
      classNames={{ input: 'tp-title-textarea' }}
      placeholder={t('page.titlePlaceholder')}
      aria-label={t('page.titleLabel')}
      value={shown}
      readOnly={readOnly}
      maxLength={2000}
      data-testid="page-title"
      onFocus={() => setFocused(true)}
      onBlur={() => {
        setFocused(false)
        save()
      }}
      onChange={(e) => onChange(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault()
          save()
          continueInBody(e.currentTarget)
        }
      }}
    />
  )
  return (
    <>
      {field}
      {typed?.refused || typed?.late ? (
        <Text fz="xs" c="orange" role="status" data-testid="title-not-saved">
          {t(typed.refused ? 'page.titleRefused' : 'page.titleLate')}
        </Text>
      ) : null}
    </>
  )
}
