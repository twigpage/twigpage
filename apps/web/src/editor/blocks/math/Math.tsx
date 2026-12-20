import { plainContentToString } from '@blocknote/core'
import { type ReactCustomBlockRenderProps, SourceBlockWithPreview } from '@blocknote/react'
import type { mathConfig } from '@twigpage/schema/editor'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { scrollableBox } from '../../keyboard/scrollable.ts'
import { DRAWING } from '../../print/printing.ts'
import { useMath } from './useMath.ts'
import './math.css'
import { RenderedMarkup } from '../shared/RenderedMarkup.tsx'

type Props = ReactCustomBlockRenderProps<typeof mathConfig>

export function MathBlock({ block, editor, contentRef }: Props) {
  const { t } = useTranslation()
  const source = plainContentToString(block.content)
  const result = useMath(source, true)
  const lastGood = useRef<string | null>(null)
  if (result?.ok) lastGood.current = result.html
  const html = result?.ok ? result.html : lastGood.current
  const root = useRef<HTMLDivElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new formula is a new element
  useEffect(() => {
    const box = root.current?.querySelector<HTMLElement>('.tp-math-display')
    return box ? scrollableBox(box, t('editor.blocks.math.inlineLabel', { source })) : undefined
  }, [html, source, t])
  return (
    <div
      className="tp-math-block"
      data-testid="math-block"
      ref={root}
      {...(result || !source.trim() ? {} : { [DRAWING]: '' })}
    >
      <SourceBlockWithPreview
        block={block}
        editor={editor}
        contentRef={contentRef}
        source={source}
        // KaTeX output from `renderToString` with `trust: false` contains only markup and styles.
        preview={html ? <RenderedMarkup className="tp-math-display" html={html} /> : undefined}
        error={
          result && !result.ok ? (
            <span className="tp-math-error" role="alert" data-testid="math-error">
              {result.error}
            </span>
          ) : undefined
        }
        errorPreview={t('editor.blocks.math.errorPreview')}
        emptySourcePlaceholder={t('editor.blocks.math.empty')}
        sourcePlaceholder={t('editor.blocks.math.placeholder')}
      />
    </div>
  )
}
