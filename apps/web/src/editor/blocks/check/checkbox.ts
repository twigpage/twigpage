import { defaultBlockSpecs } from '@blocknote/core'
import { i18next } from '../../../i18n/index.ts'

const { checkListItem: shared } = defaultBlockSpecs
// BlockNote's type says it could be missing, as for blocks that are drawn by a node view of their own.
const render = shared.implementation.render as NonNullable<typeof shared.implementation.render>

let count = 0

/**
 * BlockNote's task with three things it lacks for people who use the keyboard or a screen reader: the box is named by
 * the text beside it, it keeps the focus when it is ticked (the block is built again then), and it is switched off for
 * people who may only read.
 */
export const checkListItem: typeof shared = {
  ...shared,
  implementation: {
    ...shared.implementation,
    render(block, editor) {
      const view = render.call(this as never, block, editor)
      const input = (view.dom as HTMLElement).querySelector<HTMLInputElement>('input[type="checkbox"]')
      const text = view.contentDOM
      if (!input || !text) return view
      count += 1
      text.id = `tp-task-${count}`
      input.setAttribute('aria-labelledby', text.id)
      // Counts while the task has no text.
      input.ariaLabel = i18next.t('editor.blocks.check.label')
      input.addEventListener('change', () => {
        if (document.activeElement !== document.body && document.activeElement !== input) return
        const rebuilt = editor.domElement?.querySelector(`.bn-block-outer[data-id="${CSS.escape(block.id)}"]`)
        rebuilt?.querySelector<HTMLInputElement>('.bn-block-content input[type="checkbox"]')?.focus()
      })
      input.disabled = !editor.isEditable
      const stopListening = editor.onEditableChange((editable) => {
        input.disabled = !editable
      })
      return {
        ...view,
        // Keys on the box belong to the box; only shortcuts such as undo go on to the editor.
        stopEvent: (event: Event) =>
          event.target === input && !(event instanceof KeyboardEvent && (event.ctrlKey || event.metaKey)),
        destroy: () => {
          stopListening()
          view.destroy?.()
        },
      }
    },
  },
}
