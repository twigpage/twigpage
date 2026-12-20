import {
  type BlockConfig,
  type BlockNoteEditor,
  type BlockSpec,
  createBlockSpec,
  type PropSchema,
} from '@blocknote/core'
import type { Node } from 'prosemirror-model'
import type { EditorView, ViewMutationRecord } from 'prosemirror-view'

type Props = Record<string, string | number | boolean | undefined>

/** The DOM of one block with text: plain elements, kept for as long as the block exists. */
export interface Shell {
  dom: HTMLElement
  contentDOM: HTMLElement
  /** The properties of the block changed. */
  update(props: Props): void
  /** The text changed; `length` is its new size. */
  textChanged?(length: number): void
  destroy(): void
}

export interface ShellContext {
  blockId: string
  props: Props
  editor: BlockNoteEditor<never, never, never>
  /** The view that shows the block, or null for a static copy (clipboard, export) without controls. */
  live: LiveBlock | null
}

export interface LiveBlock {
  view: EditorView
  /** Position of the block's content node, undefined when it is no longer in the document. */
  getPos(): number | undefined
}

interface NodeViewProps extends LiveBlock {
  node: Node
}

/**
 * Replaces the rendering of an existing block spec with plain DOM for blocks that hold text and appear in large
 * numbers. Parsing, metadata, keyboard rules and external HTML stay those of the shared spec, like in
 * `withReactRendering`.
 */
export function withShellRendering<T extends string, P extends PropSchema, C extends 'inline' | 'plain'>(
  spec: BlockSpec<T, P, C>,
  createShell: (context: ShellContext) => Shell,
): BlockSpec<T, P, C> {
  const { render: _render, toExternalHTML, ...rest } = spec.implementation
  const created = createBlockSpec(
    spec.config as BlockConfig<T, P, C>,
    {
      ...rest,
      render(
        this: { renderType?: string; props?: unknown },
        block: { id: string; props: Props },
        editor: ShellContext['editor'],
      ) {
        const nodeView = this.renderType === 'nodeView' ? (this.props as NodeViewProps) : null
        const shell = createShell({
          blockId: block.id,
          props: block.props,
          editor,
          live: nodeView,
        })
        return nodeView ? nodeViewOf(shell, nodeView.node, spec.config.propSchema) : shell
      },
    } as never,
    spec.extensions ?? [],
  )() as unknown as BlockSpec<T, P, C>
  if (toExternalHTML) created.implementation.toExternalHTML = toExternalHTML
  return created
}

function nodeViewOf(shell: Shell, initial: Node, propSchema: PropSchema) {
  let shown = initial
  return {
    dom: shell.dom,
    contentDOM: shell.contentDOM,
    update(node: Node) {
      if (node.type !== shown.type) return false
      if (!node.sameMarkup(shown)) {
        // BlockNote wraps the block and writes the properties on the wrapper once, when the block is built.
        const wrapper = shell.dom.parentElement
        if (wrapper) writeProps(wrapper, node.attrs, propSchema)
        shell.update(node.attrs)
      }
      if (node.content !== shown.content) shell.textChanged?.(node.content.size)
      shown = node
      return true
    },
    // Everything outside the text belongs to the shell; ProseMirror must not read it as typed content. The same holds
    // for attributes of the element around the text: taken for a change, they would make ProseMirror build the block
    // again, which writes them again, and so on without end.
    ignoreMutation: (mutation: ViewMutationRecord) =>
      mutation.type !== 'selection' &&
      (!shell.contentDOM.contains(mutation.target) ||
        (mutation.type === 'attributes' && mutation.target === shell.contentDOM)),
    stopEvent: (event: Event) =>
      event.target instanceof Element &&
      !shell.contentDOM.contains(event.target) &&
      event.target.closest('button, input') !== null,
    destroy: () => shell.destroy(),
  }
}

/** The same attributes BlockNote writes: `data-<name>` for every property that differs from its default. */
function writeProps(element: HTMLElement, props: Props, propSchema: PropSchema): void {
  for (const [name, { default: standard }] of Object.entries(propSchema)) {
    const attribute = `data-${name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()}`
    const value = props[name]
    if (value === undefined || value === null || value === standard) element.removeAttribute(attribute)
    else element.setAttribute(attribute, String(value))
  }
}
