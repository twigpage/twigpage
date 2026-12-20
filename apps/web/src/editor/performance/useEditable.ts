import { useSyncExternalStore } from 'react'

interface Editable {
  isEditable: boolean
  onEditableChange(listener: (editable: boolean) => void): () => void
}

/**
 * Whether the person may change the document now. Blocks use this instead of `editor.isEditable`: the editor keeps its
 * rendered blocks when this changes (rights withdrawn, version history open), so they have to listen.
 */
export const useEditable = (editor: Editable): boolean =>
  useSyncExternalStore(
    (listener) => editor.onEditableChange(listener),
    () => editor.isEditable,
  )
