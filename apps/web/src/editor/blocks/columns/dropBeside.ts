import {
  type BlockNoteEditor,
  type BlockSchema,
  createExtension,
  type InlineContentSchema,
  type StyleSchema,
} from '@blocknote/core'
import type { ComputeDropPositionContext, DropCursorOptions } from '@blocknote/core/extensions'
import { Plugin, PluginKey } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'

/**
 * Dragging a block onto the left or right edge of another block puts both side by side in columns. BlockNote's drop
 * cursor already draws vertical lines; this decides when to show them and carries out the drop.
 */
type DropCursorPosition = NonNullable<ComputeDropPositionContext['defaultPosition']>
type Fragment = NonNullable<EditorView['dragging']>['slice']['content']
interface Beside {
  targetId: string
  side: 'left' | 'right'
  draggedIds: string[]
}

export const MAX_COLUMNS = 5
const state = new WeakMap<EditorView, Beside>()

/** Ids of the blocks a side-menu drag carries, outermost only. */
export function draggedBlockIds(content: Fragment): string[] {
  const ids: string[] = []
  content.forEach((node) => {
    if (node.type.isInGroup('bnBlock') && typeof node.attrs['id'] === 'string') ids.push(node.attrs['id'])
    else ids.push(...draggedBlockIds(node.content))
  })
  return ids
}

/** Which edge of a block the pointer is over, if close enough to it. */
export function besideSide(rect: { left: number; right: number; width: number }, x: number): 'left' | 'right' | null {
  if (rect.width <= 0) return null
  if (x > rect.right - Math.max(48, rect.width * 0.2)) return 'right'
  if (x < rect.left + Math.min(32, rect.width * 0.08)) return 'left'
  return null
}

function blockPos(view: EditorView, element: Element, id: string): number | null {
  try {
    const pos = view.posAtDOM(element, 0) - 1
    if (view.state.doc.nodeAt(pos)?.attrs['id'] === id) return pos
  } catch {
    // The element may already be gone; fall through to the search.
  }
  let found: number | null = null
  view.state.doc.descendants((node, pos) => {
    if (found !== null) return false
    if (node.attrs['id'] === id && node.type.name === 'blockContainer') found = pos
    return found === null
  })
  return found
}

function computeBeside<B extends BlockSchema, I extends InlineContentSchema, S extends StyleSchema>(
  editor: BlockNoteEditor<B, I, S>,
  view: EditorView,
  event: DragEvent,
): (Beside & { pos: number }) | null {
  const slice = view.dragging?.slice
  if (!slice) return null
  const hit = document.elementFromPoint(event.clientX, event.clientY)
  const outer = hit?.closest('.bn-block-outer')
  const id = outer?.getAttribute('data-id')
  if (!outer || !id || !view.dom.contains(outer)) return null
  const content = outer.querySelector(':scope > .bn-block > .bn-block-content') ?? outer
  const side = besideSide(content.getBoundingClientRect(), event.clientX)
  if (!side) return null
  const draggedIds = draggedBlockIds(slice.content)
  if (draggedIds.length === 0 || draggedIds.includes(id)) return null
  const parent = editor.getParentBlock(id)
  if (parent?.type === 'column') {
    const row = editor.getParentBlock(parent.id)
    if (!row || row.children.length >= MAX_COLUMNS) return null
  }
  const pos = blockPos(view, outer, id)
  return pos === null ? null : { targetId: id, side, draggedIds, pos }
}

export function dropCursorOptions(): DropCursorOptions {
  return {
    hooks: {
      computeDropPosition: ({ editor, event, view, defaultPosition }): DropCursorPosition | null => {
        const beside = computeBeside(editor, view, event)
        if (!beside) {
          state.delete(view)
          return defaultPosition
        }
        state.set(view, beside)
        return { pos: beside.pos, orientation: beside.side === 'left' ? 'block-vertical-left' : 'block-vertical-right' }
      },
    },
  }
}

const column = (children: unknown[]) => ({ type: 'column', props: { width: 1 }, children })

export function placeBeside<B extends BlockSchema, I extends InlineContentSchema, S extends StyleSchema>(
  editor: BlockNoteEditor<B, I, S>,
  beside: Beside,
): boolean {
  const target = editor.getBlock(beside.targetId)
  const dragged = beside.draggedIds.map((id) => editor.getBlock(id)).filter((block) => block !== undefined)
  if (!target || dragged.length === 0) return false
  editor.transact(() => {
    editor.removeBlocks(dragged)
    const current = editor.getBlock(beside.targetId)
    if (!current) return
    const parent = editor.getParentBlock(current.id)
    if (parent?.type === 'column') {
      editor.insertBlocks([column(dragged) as never], parent, beside.side === 'left' ? 'before' : 'after')
      return
    }
    const pair = beside.side === 'left' ? [column(dragged), column([current])] : [column([current]), column(dragged)]
    editor.replaceBlocks([current], [{ type: 'columnList', children: pair } as never])
  })
  return true
}

const key = new PluginKey('tpDropBeside')

export const dropBesideExtension = createExtension(({ editor }) => ({
  key: 'tpDropBeside',
  prosemirrorPlugins: [
    new Plugin({
      key,
      props: {
        handleDrop(view, _event, _slice, moved) {
          const beside = state.get(view)
          state.delete(view)
          if (!beside || !moved || !view.editable) return false
          return placeBeside(editor, beside)
        },
      },
    }),
  ],
}))
