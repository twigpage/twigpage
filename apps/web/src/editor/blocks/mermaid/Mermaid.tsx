import { plainContentToString } from '@blocknote/core'
import { type ReactCustomBlockRenderProps, SourceBlockWithPreview } from '@blocknote/react'
import { ActionIcon, Group, Text, Tooltip, useComputedColorScheme } from '@mantine/core'
import type { mermaidConfig } from '@twigpage/schema/editor'
import { Maximize2, Minus, Plus, RotateCcw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Modal } from '../../../lib/Modal.tsx'
import { useTurn } from '../../performance/heavyBlocks.ts'
import { DRAWING, usePrinting } from '../../print/printing.ts'
import { RenderedMarkup } from '../shared/RenderedMarkup.tsx'
import { type MermaidResult, type MermaidTheme, renderMermaid } from './render.ts'
import './mermaid.css'

type Props = ReactCustomBlockRenderProps<typeof mermaidConfig>

interface Drawing {
  result: MermaidResult | null
  lastSvg: string | null
  theme: MermaidTheme
  /** The result belongs to this source and theme. */
  ready: boolean
}

const PAUSE_MS = 250

/**
 * Renders the diagram after typing pauses, and keeps the last good picture while the source has an error. Does nothing
 * before it is the block's `turn`. On paper the colours are the light ones.
 */
export function useMermaid(source: string, turn: boolean): Drawing {
  const scheme = useComputedColorScheme('light')
  const printing = usePrinting()
  const theme = printing ? 'light' : scheme
  const [result, setResult] = useState<MermaidResult | null>(null)
  const [lastSvg, setLastSvg] = useState<string | null>(null)
  const [shown, setShown] = useState<string | null>(null)
  const wanted = `${theme} ${source}`
  useEffect(() => {
    if (!turn) return
    if (!source.trim()) {
      setResult(null)
      setShown(wanted)
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      void renderMermaid(source, theme).then((next) => {
        if (!alive) return
        setResult(next)
        setShown(wanted)
        if (next.ok) setLastSvg(next.svg)
      })
    }, PAUSE_MS)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [source, theme, turn, wanted])
  return { result, lastSvg, theme, ready: shown === wanted }
}

export function MermaidBlock({ block, editor, contentRef }: Props) {
  const { t } = useTranslation()
  const source = plainContentToString(block.content)
  const root = useRef<HTMLDivElement>(null)
  const { result, lastSvg, theme, ready } = useMermaid(source, useTurn(root))
  const [fullscreen, setFullscreen] = useState(false)
  const svg = result?.ok ? result.svg : lastSvg
  const error = result && !result.ok ? result.error : null
  return (
    <div
      className="tp-mermaid-block"
      data-testid="mermaid-block"
      data-theme={theme}
      ref={root}
      {...(ready ? {} : { [DRAWING]: '' })}
    >
      <SourceBlockWithPreview
        block={block}
        editor={editor}
        contentRef={contentRef}
        source={source}
        preview={svg ? <DiagramView svg={svg} onFullscreen={() => setFullscreen(true)} /> : undefined}
        error={error ? <MermaidError message={error} /> : undefined}
        errorPreview={t('editor.blocks.mermaid.errorPreview')}
        emptySourcePlaceholder={t('editor.blocks.mermaid.empty')}
        sourcePlaceholder={t('editor.blocks.mermaid.placeholder')}
      />
      {svg ? (
        <Modal
          opened={fullscreen}
          onClose={() => setFullscreen(false)}
          fullScreen
          title={t('editor.blocks.mermaid.title')}
          data-testid="mermaid-fullscreen"
        >
          <ZoomableDiagram svg={svg} />
        </Modal>
      ) : null}
    </div>
  )
}

function MermaidError({ message }: { message: string }) {
  const { t } = useTranslation()
  return (
    <div className="tp-mermaid-error" role="alert" data-testid="mermaid-error">
      <Text size="xs" fw={600}>
        {t('editor.blocks.mermaid.error')}
      </Text>
      <pre>{message}</pre>
    </div>
  )
}

function DiagramView({ svg, onFullscreen }: { svg: string; onFullscreen: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="tp-mermaid-preview">
      <div className="tp-mermaid-actions" contentEditable={false}>
        <Tooltip label={t('editor.blocks.mermaid.fullscreen')}>
          <ActionIcon
            size="sm"
            variant="default"
            aria-label={t('editor.blocks.mermaid.fullscreen')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation()
              onFullscreen()
            }}
            data-testid="mermaid-fullscreen-button"
          >
            <Maximize2 size={14} />
          </ActionIcon>
        </Tooltip>
      </div>
      {/* Mermaid's output in strict mode is sanitised SVG without scripts or links. */}
      <RenderedMarkup className="tp-mermaid-svg" html={svg} />
    </div>
  )
}

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3]

function ZoomableDiagram({ svg }: { svg: string }) {
  const { t } = useTranslation()
  const [step, setStep] = useState(2)
  const zoom = ZOOM_STEPS[step] ?? 1
  return (
    <div className="tp-mermaid-zoom">
      <Group gap={6} mb="sm">
        <ActionIcon
          variant="default"
          aria-label={t('editor.blocks.mermaid.zoomOut')}
          disabled={step === 0}
          onClick={() => setStep((s) => Math.max(0, s - 1))}
          data-testid="mermaid-zoom-out"
        >
          <Minus size={16} />
        </ActionIcon>
        <Text size="sm" w={48} ta="center" aria-live="polite">
          {Math.round(zoom * 100)}%
        </Text>
        <ActionIcon
          variant="default"
          aria-label={t('editor.blocks.mermaid.zoomIn')}
          disabled={step === ZOOM_STEPS.length - 1}
          onClick={() => setStep((s) => Math.min(ZOOM_STEPS.length - 1, s + 1))}
          data-testid="mermaid-zoom-in"
        >
          <Plus size={16} />
        </ActionIcon>
        <ActionIcon variant="default" aria-label={t('editor.blocks.mermaid.zoomReset')} onClick={() => setStep(2)}>
          <RotateCcw size={16} />
        </ActionIcon>
      </Group>
      <div className="tp-mermaid-zoom-area">
        <RenderedMarkup style={{ transform: `scale(${zoom})`, transformOrigin: 'top left' }} html={svg} />
      </div>
    </div>
  )
}
