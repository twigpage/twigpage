import { createExtension } from '@blocknote/core'
import type { Node } from 'prosemirror-model'
import { Plugin } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'

let editorCount = 0

/**
 * Tells screen readers which blocks form a list. Blocks of a list are siblings of all other blocks, so the first item
 * carries the role `list` and owns the items after it.
 *
 * BlockNote's extension `listAccessibility` does the same with decorations, and it is switched off in favour of this
 * one: ProseMirror looks through all decorations of a level for every block on it. A page with 3,000 blocks and 900
 * list items costs 2.7 million comparisons per key. Here the attributes are written once, on elements whose attributes
 * BlockNote's block view declares as not part of the document.
 */
export const listRolesExtension = createExtension(({ editor }) => {
  const types = new Set(
    Object.entries(editor.schema.blockSpecs as Record<string, { implementation: { meta?: { listItem?: boolean } } }>)
      .filter(([, spec]) => spec.implementation.meta?.listItem)
      .map(([type]) => type),
  )
  // A counter is enough: the prefix only has to differ between editors of one page. `crypto.randomUUID` would fail
  // over plain HTTP, where browsers do not offer it.
  editorCount += 1
  const prefix = `tp-list-${editorCount}-`
  return {
    key: 'twigpageListRoles',
    prosemirrorPlugins: [
      new Plugin({
        view(view) {
          const roles = new ListRoles(types, prefix)
          roles.update(null, view)
          return { update: (current, previous) => roles.update(previous.doc, current) }
        },
      }),
    ],
  }
})

export class ListRoles {
  private readonly types: ReadonlySet<string>
  private readonly prefix: string

  constructor(types: ReadonlySet<string>, prefix: string) {
    this.types = types
    this.prefix = prefix
  }

  update(before: Node | null, view: EditorView): void {
    const { doc } = view.state
    if (before === doc) return
    doc.forEach((child, position, index) => {
      const known = before && index < before.childCount ? before.child(index) : null
      if (child !== known) this.visit(known, child, position, view)
    })
  }

  /** Goes down to every group of blocks that changed. */
  private visit(before: Node | null, node: Node, position: number, view: EditorView): void {
    if (node.isTextblock || node.isLeaf) return
    const known = before?.type === node.type ? before : null
    // Blocks before and after the changed ones are the same objects as before.
    let from = 0
    let to = node.childCount
    let shift = 0
    if (known) {
      while (from < to && from < known.childCount && node.child(from) === known.child(from)) from++
      shift = known.childCount - node.childCount
      while (to > from && to + shift > from && node.child(to - 1) === known.child(to - 1 + shift)) to--
    }
    if (from === to && shift === 0) return
    if (
      node.type.isInGroup('childContainer') &&
      !(this.sameItems(known, node, from, to, shift) && this.areWritten(node, position, from, to, view))
    )
      this.writeRoles(node, position, from, to, view)
    let childPosition = position + 1
    for (let i = 0; i < to; i++) {
      const child = node.child(i)
      if (i >= from) this.visit(known && shift === 0 ? known.child(i) : null, child, childPosition, view)
      childPosition += child.nodeSize
    }
  }

  private typeOf(block: Node): string | null {
    const type = block.type.name === 'blockContainer' ? block.firstChild?.type.name : undefined
    return type && this.types.has(type) ? type : null
  }

  private sameItems(before: Node | null, node: Node, from: number, to: number, shift: number): boolean {
    if (!before || shift !== 0) return false
    for (let i = from; i < to; i++) {
      const [a, b] = [before.child(i), node.child(i)]
      if (a.attrs['id'] !== b.attrs['id'] || this.typeOf(a) !== this.typeOf(b)) return false
    }
    return true
  }

  /** ProseMirror may have built the element of a changed block again; then its role is gone. */
  private areWritten(group: Node, position: number, from: number, to: number, view: EditorView): boolean {
    let written = true
    this.eachElement(group, position, from, to, view, (type, outer) => {
      if (type !== null && outer?.firstElementChild?.getAttribute('role') !== 'listitem') written = false
    })
    return written
  }

  /** Writes the roles of the changed blocks and of the lists that reach into them. */
  private writeRoles(group: Node, position: number, from: number, to: number, view: EditorView): void {
    const typeAt = (i: number) => (i >= 0 && i < group.childCount ? this.typeOf(group.child(i)) : null)
    let start = Math.max(0, from - 1)
    while (start > 0 && typeAt(start) && typeAt(start - 1) === typeAt(start)) start--
    let end = Math.min(group.childCount, to + 1)
    while (end < group.childCount && typeAt(end - 1) && typeAt(end) === typeAt(end - 1)) end++

    let list: { element: Element; items: string[] } | null = null
    let listType: string | null = null
    const finish = () => {
      if (!list) return
      write(list.element, 'role', 'list')
      write(list.element, 'aria-owns', list.items.join(' ') || null)
      list = null
    }
    this.eachElement(group, position, start, end, view, (type, outer, block) => {
      if (type !== listType) finish()
      listType = type
      if (!outer || block.type.name !== 'blockContainer') return
      const id = type === null ? null : `${this.prefix}${String(block.attrs['id'])}`
      const item = outer.firstElementChild
      if (item) {
        write(item, 'role', id && 'listitem')
        write(item, 'id', id)
      }
      if (id && !list) {
        list = { element: outer, items: [] }
        return
      }
      write(outer, 'role', null)
      write(outer, 'aria-owns', null)
      if (id) list?.items.push(id)
    })
    finish()
  }

  private eachElement(
    group: Node,
    position: number,
    from: number,
    to: number,
    view: EditorView,
    visit: (type: string | null, outer: Element | null, block: Node) => void,
  ): void {
    let childPosition = position + 1
    for (let i = 0; i < from; i++) childPosition += group.child(i).nodeSize
    let previous: Element | null = null
    for (let i = from; i < to; i++) {
      const block = group.child(i)
      // Looking up a position takes longer the later it is on the page, so follow the siblings where possible.
      const next: Element | null = (previous as Element | null)?.nextElementSibling ?? null
      const found: globalThis.Node | null =
        next?.getAttribute('data-id') === block.attrs['id'] ? next : view.nodeDOM(childPosition)
      previous = found instanceof Element ? found : null
      visit(this.typeOf(block), previous, block)
      childPosition += block.nodeSize
    }
  }
}

function write(element: Element, name: string, value: string | null): void {
  if (element.getAttribute(name) === value) return
  if (value === null) element.removeAttribute(name)
  else element.setAttribute(name, value)
}
