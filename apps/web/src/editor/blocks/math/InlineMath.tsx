import type { StyleSchema } from '@blocknote/core'
import type { ReactCustomInlineContentRenderProps } from '@blocknote/react'
import { Button, Group, Popover, Textarea, UnstyledButton, VisuallyHidden } from '@mantine/core'
import type { inlineMathConfig } from '@twigpage/schema/editor'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { staysInView } from '../../../lib/room.ts'
import { useEditable } from '../../performance/useEditable.ts'
import { DRAWING } from '../../print/printing.ts'
import { useMath } from './useMath.ts'
import './math.css'
import { RenderedMarkup } from '../shared/RenderedMarkup.tsx'

type Props = ReactCustomInlineContentRenderProps<typeof inlineMathConfig, StyleSchema>

/**
 * A formula inside a line. Clicking it, or Enter on it, opens a small editor for the source; an empty formula opens it
 * at once. Screen readers hear the source: for readers it is a picture with that text, for writers a button.
 */
export function InlineMath({ inlineContent, updateInlineContent, editor }: Props) {
  const { t } = useTranslation()
  const source = inlineContent.props.source
  const result = useMath(source, false)
  const editable = useEditable(editor)
  const [open, setOpen] = useState(editable && source === '')
  const [draft, setDraft] = useState(source)
  useEffect(() => {
    if (!open) setDraft(source)
  }, [source, open])
  const save = () => {
    if (draft !== source) updateInlineContent({ type: 'inlineMath', props: { source: draft } })
    setOpen(false)
  }
  const shown = result?.ok ? (
    <RenderedMarkup inline html={result.html} />
  ) : source ? (
    <span className="tp-inline-math-error">{source}</span>
  ) : (
    <span className="tp-inline-math-empty">{t('editor.blocks.math.inlineEmpty')}</span>
  )
  return (
    <Popover
      {...staysInView}
      opened={open && editable}
      // A click beside it keeps what is typed, like the button does. Only Escape gives it up.
      onChange={(opened) => (opened ? setOpen(true) : save())}
      closeOnEscape={false}
      position="bottom"
      trapFocus
      returnFocus
      shadow="md"
      withinPortal
      withRoles={editable}
    >
      <Popover.Target>
        <UnstyledButton
          component="span"
          className="tp-inline-math"
          data-testid="inline-math"
          {...(result || !source.trim() ? {} : { [DRAWING]: '' })}
          role={editable ? 'button' : undefined}
          tabIndex={editable ? 0 : undefined}
          onClick={() => editable && setOpen(true)}
          onKeyDown={(event) => {
            if (!editable || (event.key !== 'Enter' && event.key !== ' ')) return
            event.preventDefault()
            setOpen(true)
          }}
        >
          {/* Read is the source; the drawn signs alone would be read without their meaning. */}
          <VisuallyHidden>
            {source ? t('editor.blocks.math.inlineLabel', { source }) : t('editor.blocks.math.inlineEmpty')}
          </VisuallyHidden>
          <span aria-hidden>{shown}</span>
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown>
        <Textarea
          autosize
          minRows={1}
          maxRows={6}
          w={280}
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
          placeholder={t('editor.blocks.math.placeholder')}
          aria-label={t('editor.blocks.math.source')}
          data-autofocus
          data-testid="inline-math-input"
          ff="monospace"
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              save()
            } else if (event.key === 'Escape') {
              event.stopPropagation()
              setOpen(false)
            }
          }}
        />
        {result && !result.ok && draft === source ? (
          <div className="tp-math-error" role="alert">
            {result.error}
          </div>
        ) : null}
        <Group justify="flex-end" mt={6}>
          <Button size="xs" onClick={save} data-testid="inline-math-save">
            {editor.dictionary.code_block.ok_button_text}
          </Button>
        </Group>
      </Popover.Dropdown>
    </Popover>
  )
}
