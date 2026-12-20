import type { Page, Role, UserRef } from '@twigpage/schema/api'
import { createContext, useContext } from 'react'
import type { BrowserEditor } from './schema.ts'

/**
 * Everything the parts of the editor (blocks, menus, comments, versions) need to know about the open page, in one
 * place. The page editor provides it; parts read it with `useEditorEnv`.
 */
export interface EditorEnv {
  page: Page
  pageId: string
  me: UserRef
  /** Role on the page as the server reported it. */
  role: Role
  /** The person may change the document now: role, connection and version preview all allow it. */
  canEdit: boolean
  /** The person may write comments (roles `comment`, `edit`, `full`). */
  canComment: boolean
  maxUploadBytes: number
  editor: BrowserEditor
  /** Opens a side panel of the editor. */
  openPanel(panel: EditorPanel | null): void
  panel: EditorPanel | null
}

export type EditorPanel = 'comments' | 'versions' | 'outline'

export const EditorEnvContext = createContext<EditorEnv | null>(null)

export function useEditorEnv(): EditorEnv {
  const env = useContext(EditorEnvContext)
  if (!env) throw new Error('useEditorEnv outside of the page editor')
  return env
}

/** For components that may also render outside a page editor, such as a block preview in a version. */
export const useOptionalEditorEnv = (): EditorEnv | null => useContext(EditorEnvContext)
