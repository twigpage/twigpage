import type { ReactCustomBlockRenderProps } from '@blocknote/react'
import type { unknownConfig } from '@twigpage/schema/editor'
import { HelpCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import './unknown.css'

type Props = ReactCustomBlockRenderProps<typeof unknownConfig>

/**
 * Imported content without a block type of its own. It shows what it was and keeps the original in `data`; it has no
 * editable text, so nothing typed here can replace the original by accident. It can only be deleted as a whole.
 */
export function Unknown({ block }: Props) {
  const { t } = useTranslation()
  const { kind, text, source } = block.props
  return (
    <div className="tp-block-card tp-unknown" contentEditable={false} data-testid="unknown-block" role="note">
      <div className="tp-unknown-head">
        <HelpCircle size={14} aria-hidden />
        <span>{t('editor.blocks.unknown.title', { kind: kind || t('editor.blocks.unknown.noKind') })}</span>
        {source ? <span className="tp-unknown-source">{source}</span> : null}
      </div>
      {text ? <div className="tp-unknown-text">{text}</div> : null}
    </div>
  )
}
