import { normaliseLanguage } from '@twigpage/schema/editor'
import { i18next } from '../../../i18n/index.ts'
import { scrollableText } from '../../keyboard/scrollable.ts'
import { type Island, islandIn } from '../../performance/islands.tsx'
import { watchNearView } from '../../performance/nearView.ts'
import type { Shell, ShellContext } from '../../performance/shellSpec.ts'
import { readFlag, writeFlag } from '../shared/storage.ts'
import { CodeBar } from './CodeBar.tsx'
import { CodeColours } from './highlightPlugin.ts'
import './code.css'

/**
 * A code block: the text is always there, the bar above it (language, wrapping, copying) and the colours only while
 * the block is near the window.
 */
export function codeShell({ blockId, props, editor, live }: ShellContext): Shell {
  const dom = document.createElement('div')
  dom.className = 'tp-code'
  dom.dataset['testid'] = 'code-block'
  const bar = document.createElement('div')
  bar.className = 'tp-block-bar tp-code-bar'
  bar.contentEditable = 'false'
  const pre = document.createElement('pre')
  pre.className = 'tp-code-pre'
  const contentDOM = document.createElement('code')
  pre.append(contentDOM)
  dom.append(bar, pre)

  let language = normaliseLanguage(String(props['language'] ?? ''))
  let wrap = readFlag('wrap', blockId)
  let island: Island | null = null
  // From the document, not from the page: the page also has the names of people whose cursor is in the code.
  const code = () => live?.view.state.doc.nodeAt(live.getPos() ?? 0)?.textContent ?? ''

  const show = () => {
    contentDOM.classList.add(`language-${language}`)
    dom.dataset['wrap'] = String(wrap)
    island?.render(
      <CodeBar
        editor={editor}
        language={language}
        wrap={wrap}
        onLanguage={(id) => editor.updateBlock(blockId, { props: { language: id } } as never)}
        onWrap={() => {
          wrap = !wrap
          writeFlag('wrap', blockId, wrap)
          show()
        }}
        code={code}
      />,
    )
  }
  show()
  if (!live) return { dom, contentDOM, update() {}, destroy() {} }

  const colours = new CodeColours(live.view, live.getPos, String(props['language'] ?? ''))
  const stopScrolling = scrollableText(pre, i18next.t('editor.blocks.code.label'), editor)
  const stopWatching = watchNearView(dom, (near) => {
    colours.show(near)
    if (near && !island) {
      island = islandIn(editor, bar)
      show()
    } else if (!near && island) {
      island.remove()
      island = null
    }
  })
  return {
    dom,
    contentDOM,
    update(next) {
      contentDOM.classList.remove(`language-${language}`)
      language = normaliseLanguage(String(next['language'] ?? ''))
      colours.setLanguage(String(next['language'] ?? ''))
      show()
    },
    textChanged: (length) => colours.codeChanged(length),
    destroy() {
      stopWatching()
      stopScrolling()
      colours.destroy()
      island?.remove()
    },
  }
}
