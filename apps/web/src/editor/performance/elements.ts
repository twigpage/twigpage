import * as Y from 'yjs'

/** The structure of a page in Yjs, as far as the selection needs it. */

// biome-ignore lint/suspicious/noExplicitAny: the event type of a Yjs type is of no interest here.
export type AnyType = Y.AbstractType<any>

/** What stands for a node between letters in the text of an element, so that it has one sign for each position. */
export const OBJECT = '\uFFFC'

export const parentOf = (type: AnyType): AnyType | null => (type._item?.parent as AnyType | undefined) ?? null

export const isBlock = (type: unknown): boolean => type instanceof Y.XmlElement && type.nodeName === 'blockContainer'

/** An element that holds text and inline nodes only, as a paragraph or a heading. */
export const isTextElement = (element: Y.XmlElement): boolean =>
  element.toArray().some((child) => child instanceof Y.XmlText) ||
  (element.length === 0 && element.nodeName !== 'blockGroup')

/** What a transaction wrote, in no particular order. Costs as much as that. */
export function* writtenIn({ doc, beforeState, afterState }: Y.Transaction): Generator<Y.Item | Y.GC> {
  for (const [client, clock] of afterState) {
    const known = beforeState.get(client) ?? 0
    if (clock === known) continue
    const structs = doc.store.clients.get(client)!
    for (let at = Y.findIndexSS(structs, known); at < structs.length; at++) yield structs[at] as Y.Item | Y.GC
  }
}

/** A relative position at an offset of the text of an element. */
export function positionIn(element: Y.XmlElement, offset: number, assoc: number): Y.RelativePosition {
  let at = 0
  for (const [index, child] of element.toArray().entries()) {
    if (child instanceof Y.XmlText) {
      if (offset <= at + child.length) return Y.createRelativePositionFromTypeIndex(child, offset - at, assoc)
      at += child.length
    } else if (offset <= at) return Y.createRelativePositionFromTypeIndex(element, index, assoc)
    else at += 1
  }
  return Y.createRelativePositionFromTypeIndex(element, element.length, assoc)
}
