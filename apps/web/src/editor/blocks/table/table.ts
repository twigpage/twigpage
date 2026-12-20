import { type BlockNoteEditor, defaultBlockSpecs } from '@blocknote/core'
import type { NodeView } from 'prosemirror-view'
import { i18next } from '../../../i18n/index.ts'
import { scrollableText } from '../../keyboard/scrollable.ts'

const { table: shared } = defaultBlockSpecs

type MakeView = (props: { editor: { schema: { cached: Record<string, unknown> } } }) => NodeView

/** BlockNote's table. Readers without a mouse can scroll one that is wider than the page. */
export const table = {
  ...shared,
  implementation: {
    ...shared.implementation,
    node: shared.implementation.node?.extend({
      addNodeView() {
        const make = this.parent?.() as MakeView | undefined
        if (!make) return null
        return ((props) => {
          const view = make(props)
          const scroller = (view.dom as HTMLElement).querySelector<HTMLElement>('.tableWrapper')
          if (!scroller) return view
          // BlockNote keeps its editor here for code that only has the document.
          const editor = props.editor.schema.cached['blockNoteEditor'] as BlockNoteEditor
          const stop = scrollableText(scroller, i18next.t('editor.blocks.table.label'), editor)
          const destroy = view.destroy?.bind(view)
          view.destroy = () => {
            stop()
            destroy?.()
          }
          return view
        }) as MakeView as never
      },
    }),
  },
} as typeof shared
