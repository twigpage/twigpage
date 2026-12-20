import './comments.css'
import { useTranslation } from 'react-i18next'
import { useEditorEnv } from '../context.tsx'
import type { EditorPart } from '../setup.ts'
import { startBlockComment, startPassageComment } from './actions.ts'
import { CommentsPanelImpl } from './CommentsPanel.tsx'
import { CommentsUiImpl } from './CommentsUi.tsx'
import { commentsStore, useCommentsState } from './state.ts'

/**
 * Comments are our own light implementation on BlockNote's comment mark: the server sets the mark, the browser only
 * shows it and the threads. No editor extension is needed beyond the mark, which the schema already has.
 */
export const commentsPart: EditorPart = { name: 'comments' }

/** Threads beside the text and the composer, rendered inside the editor view. */
export function CommentsUi() {
  return <CommentsUiImpl />
}

/** The side panel with all threads of the page. */
export function CommentsPanel() {
  return <CommentsPanelImpl />
}

/**
 * Starting a comment from the formatting toolbar (selected passage) or the side menu (whole block). `available` is
 * false when the person may not comment.
 */
export function useCommentActions(): {
  available: boolean
  startPassageComment: () => void
  startBlockComment: (blockId: string) => void
} {
  const { t } = useTranslation()
  const env = useEditorEnv()
  const ready = useCommentsState(env.editor, (s) => s.ready)
  const store = commentsStore(env.editor)
  return {
    available: env.canComment && ready,
    startPassageComment: () => {
      if (env.canComment) startPassageComment(env.editor, store, t)
    },
    startBlockComment: (blockId: string) => {
      if (env.canComment) startBlockComment(store, blockId, t)
    },
  }
}
