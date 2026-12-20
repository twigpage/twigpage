import {
  ActionIcon,
  Alert,
  Button,
  Group,
  ScrollArea,
  SegmentedControl,
  Skeleton,
  Stack,
  Text,
  Title,
} from '@mantine/core'
import { X } from 'lucide-react'
import { useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { showsError } from '../../databases/query-state.ts'
import { useEditorEnv } from '../context.tsx'
import type { BrowserEditor } from '../schema.ts'
import { DraftComposer } from './DraftComposer.tsx'
import { useThreadActions, useThreads } from './data.ts'
import { markElements, scrollToThread } from './dom.ts'
import { useThreadsWithDraft } from './drafts.ts'
import { commentsStore, selectThread, useCommentsState } from './state.ts'
import { type ThreadContext, ThreadView } from './ThreadView.tsx'
import { filterThreads, knownPeople, NO_THREADS, orderThreads, type ThreadFilter } from './threads.ts'

/** All threads of the page, in the order of the page, filtered by open or resolved. */
export function CommentsPanelImpl() {
  const { t } = useTranslation()
  const env = useEditorEnv()
  const { editor, pageId, me } = env
  const store = commentsStore(editor)
  const filter = useCommentsState(editor, (s) => s.filter)
  const activeId = useCommentsState(editor, (s) => s.activeThreadId)
  const query = useThreads(pageId)
  const actions = useThreadActions(pageId, me)
  const threads = query.data ?? NO_THREADS
  const context: ThreadContext = useMemo(
    () => ({ pageId, me, role: env.role, canComment: env.canComment, actions, people: knownPeople(threads, me) }),
    [pageId, me, env.role, env.canComment, actions, threads],
  )
  // The block order is read again whenever the threads change.
  const unfinished = useThreadsWithDraft(pageId, threads)
  const shown = useMemo(() => {
    const wanted = new Set([...filterThreads(threads, filter).map((thread) => thread.id), ...unfinished.split(' ')])
    return orderThreads(
      threads.filter((thread) => wanted.has(thread.id)),
      blockOrder(editor),
    )
  }, [threads, filter, editor, unfinished])
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!activeId) return
    listRef.current
      ?.querySelector(`[data-thread-id="${CSS.escape(activeId)}"]`)
      ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [activeId])

  const root = editor.domElement
  const empty = { open: 'emptyOpen', resolved: 'emptyResolved', all: 'emptyAll' }[filter]
  return (
    <aside
      className="tp-editor-panel tp-comments-panel"
      aria-label={t('editor.comments.title')}
      data-testid="comments-panel"
    >
      <Group justify="space-between" px="md" pt="sm" pb={6} wrap="nowrap">
        <Title order={2} size="h5">
          {t('editor.comments.title')}
        </Title>
        <ActionIcon
          variant="subtle"
          color="gray"
          aria-label={t('editor.comments.close')}
          onClick={() => env.openPanel(null)}
          data-testid="comments-panel-close"
        >
          <X size={18} />
        </ActionIcon>
      </Group>
      <div className="tp-comments-panel-filter">
        <SegmentedControl
          fullWidth
          size="xs"
          value={filter}
          onChange={(value) => store.setState({ filter: value as ThreadFilter })}
          data={[
            { value: 'open', label: t('editor.comments.filter.open') },
            { value: 'resolved', label: t('editor.comments.filter.resolved') },
            { value: 'all', label: t('editor.comments.filter.all') },
          ]}
          data-testid="comments-filter"
        />
      </div>
      {!env.canEdit && env.canComment ? (
        <Text size="xs" c="dimmed" px="md" pb={6}>
          {t('editor.comments.readOnlyHint')}
        </Text>
      ) : null}
      <ScrollArea className="tp-comments-panel-list" type="auto" viewportRef={listRef}>
        <Stack gap="sm" p="md" pt={4}>
          {query.isPending ? (
            <>
              <Skeleton height={72} radius="md" />
              <Skeleton height={72} radius="md" />
            </>
          ) : showsError(query) ? (
            <Alert color="red" title={t('editor.comments.loadFailed')}>
              <Button size="xs" variant="light" color="red" onClick={() => void query.refetch()}>
                {t('editor.comments.retry')}
              </Button>
            </Alert>
          ) : shown.length === 0 ? (
            <Text size="sm" c="dimmed" ta="center" py="lg" data-testid="comments-empty">
              {t(`editor.comments.${empty}`)}
            </Text>
          ) : (
            shown.map((thread) => (
              <div
                key={thread.id}
                className="tp-comments-panel-item"
                data-active={thread.id === activeId || undefined}
                data-thread-id={thread.id}
              >
                <ThreadView
                  thread={thread}
                  context={context}
                  passageMissing={thread.quote !== null && !!root && markElements(root, thread.id).length === 0}
                  onActivate={() => {
                    if (store.getState().activeThreadId === thread.id) return
                    selectThread(store, thread.id)
                    if (root) scrollToThread(root, thread)
                  }}
                  onQuoteClick={() => root && scrollToThread(root, thread)}
                />
              </div>
            ))
          )}
        </Stack>
      </ScrollArea>
      {env.canComment ? (
        <div className="tp-comments-panel-new">
          <PageComposer />
        </div>
      ) : null}
    </aside>
  )
}

function PageComposer() {
  return <DraftComposer draft={{ kind: 'page' }} />
}

/** Position of every block in the document, for sorting threads like the page. */
function blockOrder(editor: BrowserEditor): Map<string, number> {
  const order = new Map<string, number>()
  editor.prosemirrorState.doc.descendants((node) => {
    if (node.type.name === 'blockContainer') order.set(node.attrs['id'] as string, order.size)
    // Text inside blocks holds no further blocks.
    return !node.isTextblock
  })
  return order
}
