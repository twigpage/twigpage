/** Anything that can tell whether the person may change the document, such as the editor. */
interface Editable {
  isEditable: boolean
  onEditableChange(listener: (editable: boolean) => void): () => void
}

const observed = new WeakMap<Element, () => void>()
let sizes: ResizeObserver | undefined

/** Calls `listener` when the size of an element changes, also once at the start. Nothing without the browser API. */
function watchSize(element: Element, listener: () => void): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {}
  sizes ??= new ResizeObserver((entries) => {
    for (const entry of entries) observed.get(entry.target)?.()
  })
  observed.set(element, listener)
  sizes.observe(element)
  return () => {
    sizes?.unobserve(element)
    observed.delete(element)
  }
}

/**
 * Lets people without a mouse reach what is cut off at the side of a box: while it is wider than its frame, Tab stops
 * there and the arrow keys move it. `name` says what it is. Not every browser does this by itself.
 */
export function scrollableBox(element: HTMLElement, name: string): () => void {
  const update = () => {
    if (element.scrollWidth > element.clientWidth) {
      element.tabIndex = 0
      element.setAttribute('role', 'group')
      element.setAttribute('aria-label', name)
    } else clear()
  }
  const clear = () => {
    for (const attribute of ['tabindex', 'role', 'aria-label']) element.removeAttribute(attribute)
  }
  const stops = [element, ...element.children].map((each) => watchSize(each, update))
  return () => {
    for (const stop of stops) stop()
    clear()
  }
}

/**
 * The same for text of the document (code, tables). Somebody who may write moves the caret through it, which scrolls
 * the box along; a focus of its own would take the keys away from the editor. Readers have no caret, so for them the
 * box gets the focus. Nothing is measured while somebody can type.
 */
export function scrollableText(element: HTMLElement, name: string, editor: Editable): () => void {
  // No change for the browser ("inherit" is what it does anyway); it states for accessibility checks, which look at
  // this element alone, that the text in it can be edited like the text around it.
  element.setAttribute('contenteditable', 'inherit')
  let stop: (() => void) | null = null
  const update = (editable: boolean) => {
    if (editable) {
      stop?.()
      stop = null
    } else stop ??= scrollableBox(element, name)
  }
  update(editor.isEditable)
  const unsubscribe = editor.onEditableChange(update)
  return () => {
    unsubscribe()
    stop?.()
  }
}
