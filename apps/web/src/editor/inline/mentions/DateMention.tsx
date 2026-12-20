import { createReactInlineContentSpec } from '@blocknote/react'
import { Button, Group, Popover, Stack, TextInput } from '@mantine/core'
import { dateMentionConfig } from '@twigpage/schema/editor'
import { CalendarDays } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { staysInView } from '../../../lib/room.ts'
import { formatMentionRange } from './dates.ts'

interface Props {
  date: string
  end: string
  editable: boolean
  onChange: (value: { date: string; end: string }) => void
}

/** A date in the text. Click it to pick another day or a range; readers only see it. */
export function DateMentionChip({ date, end, editable, onChange }: Props) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const label = formatMentionRange(date, end, i18n.language)
  const content = (
    <>
      <CalendarDays size={13} aria-hidden />
      <span className="tp-mention-text">{label || t('editor.mentions.noDate')}</span>
    </>
  )
  if (!editable)
    return (
      <span className="tp-mention tp-date-mention" data-testid="date-mention" data-date={date}>
        {content}
      </span>
    )
  const chip = (
    <button
      type="button"
      className="tp-mention tp-date-mention"
      data-testid="date-mention"
      data-date={date}
      aria-label={t('editor.mentions.editDate', { date: label })}
      onClick={() => setOpen((o) => !o)}
    >
      {content}
    </button>
  )
  return (
    <Popover
      {...staysInView}
      opened={open}
      onChange={setOpen}
      position="bottom-start"
      withinPortal
      shadow="md"
      trapFocus
    >
      <Popover.Target>{chip}</Popover.Target>
      <Popover.Dropdown>
        <DateForm
          date={date}
          end={end}
          onSave={(value) => {
            onChange(value)
            setOpen(false)
          }}
        />
      </Popover.Dropdown>
    </Popover>
  )
}

function DateForm({ date, end, onSave }: { date: string; end: string; onSave: Props['onChange'] }) {
  const { t } = useTranslation()
  const [start, setStart] = useState(date.slice(0, 10))
  const [until, setUntil] = useState(end.slice(0, 10))
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        if (start) onSave({ date: start, end: until && until > start ? until : '' })
      }}
    >
      <Stack gap="xs" w={220}>
        <TextInput
          type="date"
          label={t('editor.mentions.date')}
          value={start}
          onChange={(e) => setStart(e.currentTarget.value)}
          required
          data-testid="date-mention-start"
        />
        <TextInput
          type="date"
          label={t('editor.mentions.endDate')}
          value={until}
          min={start}
          onChange={(e) => setUntil(e.currentTarget.value)}
          data-testid="date-mention-end"
        />
        <Group justify="flex-end" gap="xs">
          {until ? (
            <Button variant="subtle" size="xs" onClick={() => setUntil('')}>
              {t('editor.mentions.removeEnd')}
            </Button>
          ) : null}
          <Button type="submit" size="xs" data-testid="date-mention-save">
            {t('common.save')}
          </Button>
        </Group>
      </Stack>
    </form>
  )
}

export const dateMentionSpec = createReactInlineContentSpec(dateMentionConfig, {
  render: ({ inlineContent, updateInlineContent, editor }) => (
    <DateMentionChip
      date={inlineContent.props.date}
      end={inlineContent.props.end}
      editable={editor.isEditable}
      onChange={(props) => updateInlineContent({ type: 'dateMention', props })}
    />
  ),
  toExternalHTML: ({ inlineContent }) => (
    <time
      dateTime={inlineContent.props.date}
      data-tp-inline="dateMention"
      data-prop-date={inlineContent.props.date}
      data-prop-end={inlineContent.props.end}
    >
      {inlineContent.props.end ? `${inlineContent.props.date} – ${inlineContent.props.end}` : inlineContent.props.date}
    </time>
  ),
  parse: (el) =>
    el.dataset['tpInline'] === 'dateMention'
      ? { date: el.getAttribute('data-prop-date') ?? '', end: el.getAttribute('data-prop-end') ?? '' }
      : undefined,
})
