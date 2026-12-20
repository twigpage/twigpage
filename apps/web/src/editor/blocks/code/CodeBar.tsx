import { ActionIcon, Tooltip } from '@mantine/core'
import { Check, Copy, WrapText } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { copyText } from '../../../lib/clipboard.ts'
import { useEditable } from '../../performance/useEditable.ts'
import { LanguagePicker } from './LanguagePicker.tsx'

interface Props {
  editor: Parameters<typeof useEditable>[0]
  language: string
  wrap: boolean
  onLanguage: (id: string) => void
  onWrap: () => void
  code: () => string
}

/** The bar above a code block. */
export function CodeBar({ editor, language, wrap, onLanguage, onWrap, code }: Props) {
  const { t } = useTranslation()
  const editable = useEditable(editor)
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await copyText(code())
    } catch (error) {
      console.error('Copying the code failed', error)
      return
    }
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }
  return (
    <>
      <LanguagePicker value={language} disabled={!editable} onChange={onLanguage} />
      <span className="tp-code-spacer" />
      <Tooltip label={wrap ? t('editor.blocks.code.noWrap') : t('editor.blocks.code.wrap')}>
        <ActionIcon
          size="sm"
          variant={wrap ? 'light' : 'subtle'}
          color="gray"
          aria-label={t('editor.blocks.code.wrap')}
          aria-pressed={wrap}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onWrap}
          data-testid="code-wrap"
        >
          <WrapText size={14} />
        </ActionIcon>
      </Tooltip>
      <Tooltip label={copied ? t('editor.blocks.code.copied') : t('editor.blocks.code.copy')}>
        <ActionIcon
          size="sm"
          variant="subtle"
          color={copied ? 'green' : 'gray'}
          aria-label={t('editor.blocks.code.copy')}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void copy()}
          data-testid="code-copy"
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </ActionIcon>
      </Tooltip>
    </>
  )
}
