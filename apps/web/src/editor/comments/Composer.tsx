import { Avatar, Button, Group, Popover, Text, Textarea, UnstyledButton } from '@mantine/core'
import { useDebouncedValue } from '@mantine/hooks'
import { useQuery } from '@tanstack/react-query'
import type { UserRef } from '@twigpage/schema/api'
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client.ts'
import { keys } from '../../api/queries.ts'
import { initials } from '../chrome/EditorHeader.tsx'
import { colorOf } from '../collab/presence.ts'
import { bodyToDraft, draftToBody, insertMention, type MentionRef, mentionQueryAt } from './body.ts'
import { type DraftKey, keepDraft, useDraft } from './drafts.ts'

interface ComposerProps {
  pageId: string
  /** What the text is for. What is typed is kept under this key when the field goes away. */
  draftKey: DraftKey
  /** Body to edit; empty for a new comment. */
  initialBody?: string
  placeholder: string
  submitLabel: string
  onSubmit: (body: string) => Promise<unknown>
  onCancel?: () => void
  autoFocus?: boolean
  testId: string
  /** Shows the buttons only once something is typed, for the reply field under a thread. */
  quiet?: boolean
}

const MAX_BODY = 20_000

/**
 * Text field for comments with `@` mentions. Enter sends, Shift+Enter starts a new line. A field that is shown again
 * goes on with what was typed in it before.
 */
export function Composer(props: ComposerProps) {
  const { t } = useTranslation()
  const { pageId, draftKey } = props
  const [initial] = useState(() => bodyToDraft(props.initialBody ?? ''))
  const { text, mentions } = useDraft(pageId, draftKey) ?? initial
  const [caret, setCaret] = useState(text.length)
  const [focused, setFocused] = useState(false)
  const [busy, setBusy] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const ref = useRef<HTMLTextAreaElement>(null)

  const typed = focused ? mentionQueryAt(text, caret) : null
  // Text behind a name that was just picked is no new search; without this the list reopens with "nobody found".
  const mention = typed && !mentions.some((m) => typed.query.startsWith(m.name)) ? typed : null
  const [query] = useDebouncedValue(mention?.query ?? null, 150)
  const people = useQuery({
    queryKey: keys.people(query ?? ''),
    queryFn: ({ signal }) => api.users(query ?? '', signal),
    enabled: query !== null,
    staleTime: 60_000,
  })
  const options = mention ? (people.data ?? []).slice(0, 8) : []
  const listOpen = mention !== null && query !== null
  const listId = useId()

  // The highlight goes back to the first person whenever the search changes (adjusted during render, no extra pass).
  const [highlightFor, setHighlightFor] = useState<string | null>(null)
  if ((mention?.query ?? null) !== highlightFor) {
    setHighlightFor(mention?.query ?? null)
    setHighlight(0)
  }
  useEffect(() => {
    if (props.autoFocus) ref.current?.focus()
  }, [props.autoFocus])

  const write = (next: string, nextMentions: readonly MentionRef[]) =>
    keepDraft(pageId, draftKey, next === initial.text ? null : { text: next, mentions: nextMentions })
  const cancel = () => {
    keepDraft(pageId, draftKey, null)
    props.onCancel?.()
  }

  const body = draftToBody(text, mentions)
  const canSend = body.length > 0 && body.length <= MAX_BODY && !busy

  const pick = (person: UserRef) => {
    if (!mention) return
    const next = insertMention(text, caret, mention.start, { id: person.id, name: person.name })
    const all = mentions.some((m) => m.id === person.id)
      ? mentions
      : [...mentions, { id: person.id, name: person.name }]
    // Synchronous on purpose: a key typed right after the pick must land behind the name, not race a later render.
    flushSync(() => {
      write(next.text, all)
      setCaret(next.caret)
    })
    ref.current?.focus()
    ref.current?.setSelectionRange(next.caret, next.caret)
  }

  const submit = async () => {
    if (!canSend) return
    setBusy(true)
    try {
      await props.onSubmit(body)
      keepDraft(pageId, draftKey, null)
    } catch {
      // The text stays so that nothing typed is lost; `onSubmit` has already told the person what went wrong.
    } finally {
      setBusy(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (listOpen && options.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        setHighlight((index) => (index + step + options.length) % options.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        pick(options[highlight] ?? options[0]!)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submit()
    } else if (event.key === 'Escape') {
      event.stopPropagation()
      if (listOpen) setFocused(false)
      else if (text.trim() === '') cancel()
      else ref.current?.blur()
    }
  }

  const showButtons = !props.quiet || text.trim() !== '' || props.initialBody !== undefined
  return (
    <div className="tp-comment-composer" data-testid={props.testId}>
      <Popover
        opened={listOpen}
        position="bottom-start"
        width="target"
        shadow="md"
        withinPortal={false}
        trapFocus={false}
        // The roles Mantine would add belong to a button that opens something; this is a text field with suggestions.
        withRoles={false}
      >
        <Popover.Target>
          <Textarea
            ref={ref}
            value={text}
            placeholder={props.placeholder}
            aria-label={props.placeholder}
            aria-autocomplete="list"
            aria-controls={listOpen ? listId : undefined}
            aria-activedescendant={listOpen && options.length > 0 ? `${listId}-${highlight}` : undefined}
            autosize
            minRows={1}
            maxRows={10}
            maxLength={MAX_BODY}
            disabled={busy}
            onChange={(event) => {
              write(event.currentTarget.value, mentions)
              setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length)
            }}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
            onFocus={() => setFocused(true)}
            onBlur={() => setTimeout(() => setFocused(false), 150)}
            onKeyDown={onKeyDown}
            data-testid={`${props.testId}-input`}
          />
        </Popover.Target>
        <Popover.Dropdown p={4} id={listId} role="listbox" aria-label={t('editor.comments.mentionSearch')}>
          {options.length === 0 ? (
            <Text size="sm" c="dimmed" px="xs" py={4}>
              {people.isFetching ? '…' : t('editor.comments.mentionNone')}
            </Text>
          ) : (
            options.map((person, index) => (
              <UnstyledButton
                key={person.id}
                id={`${listId}-${index}`}
                tabIndex={-1}
                className="tp-comment-mention-option"
                data-active={index === highlight || undefined}
                role="option"
                aria-selected={index === highlight}
                onMouseDown={(event) => {
                  event.preventDefault()
                  pick(person)
                }}
                data-testid="comment-mention-option"
              >
                <Group gap={8} wrap="nowrap">
                  <Avatar
                    size={22}
                    radius="xl"
                    color="white"
                    styles={{ placeholder: { background: colorOf(person.id), color: 'white' } }}
                  >
                    {initials(person.name)}
                  </Avatar>
                  <Text size="sm" truncate>
                    {person.name}
                  </Text>
                </Group>
              </UnstyledButton>
            ))
          )}
        </Popover.Dropdown>
      </Popover>
      {showButtons ? (
        <Group justify="flex-end" gap={6} mt={6}>
          {props.onCancel ? (
            <Button
              size="compact-sm"
              variant="subtle"
              color="gray"
              onClick={cancel}
              data-testid={`${props.testId}-cancel`}
            >
              {t('editor.comments.cancel')}
            </Button>
          ) : null}
          <Button
            size="compact-sm"
            onClick={() => void submit()}
            disabled={!canSend}
            loading={busy}
            data-testid={`${props.testId}-submit`}
          >
            {props.submitLabel}
          </Button>
        </Group>
      ) : null}
    </div>
  )
}
