import type { ReactCustomBlockRenderProps } from '@blocknote/react'
import type { tableOfContentsConfig } from '@twigpage/schema/editor'
import { ListTree } from 'lucide-react'
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { revealBlock } from '../../chrome/useBlockLinks.ts'
import type { BrowserEditor } from '../../schema.ts'
import { headingsStore, indentLevels } from './headings.ts'
import './toc.css'

type Props = ReactCustomBlockRenderProps<typeof tableOfContentsConfig>

export function TableOfContents({ editor }: Props) {
  const { t } = useTranslation()
  const store = useMemo(() => headingsStore(editor), [editor])
  const headings = useSyncExternalStore(store.subscribe, store.get)
  const indents = useMemo(() => indentLevels(headings), [headings])
  const nav = useRef<HTMLElement>(null)
  // A press on an entry is not for the editor. It would select the whole block and scroll it into view, and with a list
  // taller than the window the entry moves away under the pointer before the click is complete.
  useEffect(() => {
    const element = nav.current
    if (!element) return
    const keep = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('a')) return
      event.stopPropagation()
      event.preventDefault()
    }
    element.addEventListener('mousedown', keep)
    return () => element.removeEventListener('mousedown', keep)
  }, [])
  return (
    <nav
      ref={nav}
      className="tp-toc"
      contentEditable={false}
      aria-label={t('editor.blocks.toc.label')}
      data-testid="toc"
    >
      {headings.length === 0 ? (
        <div className="tp-toc-empty">
          <ListTree size={16} aria-hidden />
          {t('editor.blocks.toc.empty')}
        </div>
      ) : (
        <ul>
          {headings.map((heading, i) => (
            <li key={heading.id} style={{ paddingInlineStart: `${(indents[i] ?? 0) * 16}px` }}>
              <a
                href={`#${heading.id}`}
                data-testid="toc-entry"
                onClick={(event) => {
                  event.preventDefault()
                  revealBlock(editor as unknown as BrowserEditor, heading.id)
                  window.history.replaceState(null, '', `#${heading.id}`)
                }}
              >
                {heading.text}
              </a>
            </li>
          ))}
        </ul>
      )}
    </nav>
  )
}
