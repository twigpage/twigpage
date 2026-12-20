import { i18next } from '../../../i18n/index.ts'
import { type Island, islandIn } from '../../performance/islands.tsx'
import type { Shell, ShellContext } from '../../performance/shellSpec.ts'
import { CalloutMenu } from './CalloutMenu.tsx'
import './callout.css'

const DEFAULT_ICON = '💡'

/** A callout: icon and text in a coloured box. The menu for icon and colour exists only while it is open. */
export function calloutShell({ blockId, props, editor, live }: ShellContext): Shell {
  const dom = document.createElement('div')
  dom.className = 'tp-callout-box'
  dom.dataset['testid'] = 'callout'
  const slot = document.createElement('div')
  slot.className = 'tp-callout-icon-slot'
  slot.contentEditable = 'false'
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'tp-callout-icon-button'
  button.dataset['testid'] = 'callout-icon'
  button.ariaLabel = i18next.t('editor.blocks.callout.changeIcon')
  button.ariaHasPopup = 'dialog'
  slot.append(button)
  const contentDOM = document.createElement('div')
  contentDOM.className = 'tp-callout-content'
  dom.append(slot, contentDOM)

  let current = props
  let menu: Island | null = null

  const show = () => {
    dom.dataset['tpColor'] = String(current['backgroundColor'])
    button.textContent = String(current['icon'] || DEFAULT_ICON)
    button.ariaExpanded = String(menu !== null)
    menu?.render(
      <CalloutMenu
        color={String(current['backgroundColor'])}
        colorNames={editor.dictionary.color_picker.colors}
        onColor={(backgroundColor) => editor.updateBlock(blockId, { props: { backgroundColor } } as never)}
        onIcon={(icon) => {
          editor.updateBlock(blockId, { props: { icon } } as never)
          close()
        }}
        onClose={close}
      />,
    )
  }
  const close = () => {
    menu?.remove()
    menu = null
    show()
  }
  show()
  if (!live) return { dom, contentDOM, update() {}, destroy() {} }

  // A press on the icon first closes the open menu like every press outside of it; the click must not open it again.
  let wasOpen = false
  button.addEventListener('pointerdown', () => {
    wasOpen = menu !== null
  })
  button.addEventListener('click', (event) => {
    // A click from the keyboard has no press before it.
    if (event.detail > 0 && wasOpen) return
    if (menu) return close()
    menu = islandIn(editor, slot)
    show()
  })
  // BlockNote also colours the whole block; `editor.css` takes that back by this mark. The block is around this
  // element only after ProseMirror has put it into the page.
  let block: Element | null = null
  queueMicrotask(() => {
    block = dom.closest('.bn-block')
    block?.setAttribute('data-tp-callout', '')
  })
  const editable = () => {
    button.disabled = !editor.isEditable
  }
  editable()
  const stopListening = editor.onEditableChange(editable)
  return {
    dom,
    contentDOM,
    update(next) {
      current = next
      show()
    },
    destroy() {
      block?.removeAttribute('data-tp-callout')
      stopListening()
      menu?.remove()
    },
  }
}
