import { Text } from '@mantine/core'
import { useTranslation } from 'react-i18next'
import { useEditorEnv } from '../context.tsx'
import { Composer } from './Composer.tsx'
import { useThreadActions } from './data.ts'
import { withFeedback } from './feedback.ts'
import { passageFromRange } from './passage.ts'
import { commentsStore, type Draft } from './state.ts'

/** The first comment of a new thread on a passage, a block or the whole page. */
export function DraftComposer({ draft, onDone }: { draft: Draft; onDone?: () => void }) {
  const { t } = useTranslation()
  const env = useEditorEnv()
  const actions = useThreadActions(env.pageId, env.me)
  const store = commentsStore(env.editor)
  const submit = async (body: string) => {
    // The words may have changed since the comment was started.
    const range = draft.kind === 'passage' ? draft.range() : null
    const words = range && passageFromRange(env.editor.prosemirrorState.doc, range.from, range.to)
    const passage = draft.kind === 'passage' ? (words ?? draft.passage) : null
    const thread = await withFeedback(t, () =>
      actions.create({
        blockId: draft.kind === 'block' ? draft.blockId : (passage?.blockId ?? null),
        passage: passage && { text: passage.text, occurrence: passage.occurrence },
        body,
      }),
    )
    if (draft.kind === 'page') onDone?.()
    else store.setState({ draft: null, activeThreadId: thread.id })
  }
  return (
    <div
      className={draft.kind === 'page' ? 'tp-comment-draft' : 'tp-comment-draft tp-comment-draft-place'}
      data-testid="comment-draft"
    >
      {draft.kind === 'passage' ? (
        <Text size="xs" lineClamp={2} className="tp-thread-quote tp-thread-quote-static" mb={8}>
          {draft.passage.text}
        </Text>
      ) : draft.kind === 'block' ? (
        <Text size="xs" c="dimmed" mb={6}>
          {t('editor.comments.onBlock')}
        </Text>
      ) : null}
      <Composer
        pageId={env.pageId}
        draftKey={draft.kind === 'page' ? 'page' : 'place'}
        autoFocus={draft.kind !== 'page'}
        placeholder={draft.kind === 'page' ? t('editor.comments.newOnPage') : t('editor.comments.placeholderNew')}
        submitLabel={t('editor.comments.send')}
        onSubmit={submit}
        onCancel={draft.kind === 'page' ? onDone : () => store.setState({ draft: null })}
        quiet={draft.kind === 'page'}
        testId="comment-composer"
      />
    </div>
  )
}
