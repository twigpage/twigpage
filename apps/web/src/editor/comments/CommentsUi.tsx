import { Button, Paper, Popover, UnstyledButton } from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'
import type { CommentThread } from '@twigpage/schema/api'
import { MessageSquarePlus, MessageSquareText } from 'lucide-react'
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Drawer } from '../../lib/Modal.tsx'
import { staysInView } from '../../lib/room.ts'
import { useEditorEnv } from '../context.tsx'
import type { BrowserEditor } from '../schema.ts'
import { keepDraftVisible, restoreDraft, startPassageComment } from './actions.ts'
import { DraftComposer } from './DraftComposer.tsx'
import { useThreadActions, useThreads } from './data.ts'
import { anchorElement, markElements, rangeRects, scrollToThread, threadIdsAt, visibleRight } from './dom.ts'
import { rescueDrafts, useHasDraft, useThreadsWithDraft } from './drafts.ts'
import { fitsMargin, layoutCards, MARGIN_CARD_WIDTH, MARGIN_GAP } from './layout.ts'
import { commentsStore, type Draft, selectThread, useCommentsState } from './state.ts'
import { type ThreadContext, ThreadView } from './ThreadView.tsx'
import { knownPeople, NO_THREADS } from './threads.ts'

type Mode = 'margin' | 'popover' | 'drawer'

interface Box {
  top: number
  left: number
  width: number
  height: number
}

/**
 * Threads beside the text. With room on the right the threads are cards next to their passages; otherwise the
 * selected thread opens in a popover at its passage, and on phones in a drawer from the bottom.
 */
export function CommentsUiImpl() {
  const { t } = useTranslation()
  const env = useEditorEnv()
  const { editor, pageId, me } = env
  const store = commentsStore(editor)
  const activeId = useCommentsState(editor, (s) => s.activeThreadId)
  const hoverId = useCommentsState(editor, (s) => s.hoverThreadId)
  const draft = useCommentsState(editor, (s) => s.draft)
  const threadsQuery = useThreads(pageId)
  const actions = useThreadActions(pageId, me)
  const threads = threadsQuery.data ?? NO_THREADS
  // Also threads that somebody resolved while this person was writing in them.
  const unfinished = useThreadsWithDraft(pageId, threads)
  const openThreads = useMemo(() => {
    const ids = unfinished.split(' ')
    return threads.filter((thread) => thread.resolvedAt === null || ids.includes(thread.id))
  }, [threads, unfinished])
  const context: ThreadContext = useMemo(
    () => ({ pageId, me, role: env.role, canComment: env.canComment, actions, people: knownPeople(threads, me) }),
    [pageId, me, env.role, env.canComment, actions, threads],
  )
  const phone = useMediaQuery('(max-width: 640px)') ?? false
  const layerRef = useRef<HTMLDivElement>(null)
  // Without threads or a draft there is nothing to place, so typing does not pay for measuring a long page.
  const placing = openThreads.length > 0 || draft !== null
  const tick = useLayoutTick(editor, placing)
  const [roomForMargin, setRoomForMargin] = useState(false)
  const panelOpen = env.panel === 'comments'
  const mode: Mode = phone ? 'drawer' : roomForMargin && !panelOpen ? 'margin' : 'popover'

  const { openPanel } = env
  const movedToPage = useCallback(() => {
    notifications.show({ id: 'comment-moved', message: t('editor.comments.movedToPage'), autoClose: 8000 })
    openPanel('comments')
  }, [openPanel, t])

  useEffect(() => {
    store.setState({ ready: true, pageId })
    if (restoreDraft(editor, store)) movedToPage()
    return () => store.setState({ ready: false, activeThreadId: null, hoverThreadId: null, draft: null })
  }, [store, editor, pageId, movedToPage])

  // A thread or a comment that somebody deletes takes nothing with it that is being written in it.
  const loaded = threadsQuery.isSuccess && !threadsQuery.isPlaceholderData
  useEffect(() => {
    if (loaded && rescueDrafts(pageId, threads)) movedToPage()
  }, [loaded, pageId, threads, movedToPage])

  // A thread that disappeared (deleted, or resolved elsewhere) is no longer selected.
  useEffect(() => {
    if (activeId && !threads.some((thread) => thread.id === activeId)) store.setState({ activeThreadId: null })
  }, [activeId, threads, store])

  useMarkInteractions(editor, openThreads, panelOpen)
  useCommentShortcut(editor, env.canComment)

  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` stands for every change of the text
  useEffect(() => {
    if (draft && keepDraftVisible(editor, store)) movedToPage()
  }, [editor, store, draft, tick, movedToPage])

  // Measure where everything is, after every change of document, size or threads.
  const [anchors, setAnchors] = useState<Map<string, Box>>(new Map())
  const [draftBoxes, setDraftBoxes] = useState<Box[]>([])
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` stands for every change that moves things
  useLayoutEffect(() => {
    const layer = layerRef.current
    const root = editor.domElement
    if (!layer || !root) return
    if (!placing) {
      setAnchors((previous) => (previous.size === 0 ? previous : new Map()))
      setDraftBoxes((previous) => (previous.length === 0 ? previous : []))
      return
    }
    const base = layer.getBoundingClientRect()
    const box = (rect: DOMRect): Box => ({
      top: rect.top - base.top,
      left: rect.left - base.left,
      width: rect.width,
      height: rect.height,
    })
    const next = new Map<string, Box>()
    for (const thread of openThreads) {
      const element = anchorElement(root, thread)
      if (element) next.set(thread.id, box(element.getBoundingClientRect()))
    }
    setAnchors((previous) => (sameBoxes(previous, next) ? previous : next))
    const nextDraft = draftRects(editor, draft).map(box)
    setDraftBoxes((previous) => (sameList(previous, nextDraft) ? previous : nextDraft))
    setRoomForMargin(fitsMargin(base.right, visibleRight(layer)))
  }, [editor, openThreads, draft, placing, tick])

  const activeThread = threads.find((thread) => thread.id === activeId) ?? null
  const draftAnchor = draft ? draftAnchorBox(editor, draft, draftBoxes, layerRef.current) : null
  // Clicks beside it, Escape and the like: what is typed stays, see `selectThread`.
  const close = useCallback(() => selectThread(store, null), [store])
  const typed = useHasDraft(pageId, 'place')
  // Where only one of the two has room, a selected thread covers the new comment until it is closed.
  const threadShown = activeThread && (mode === 'drawer' || (!panelOpen && anchors.has(activeThread.id)))
  const inFront = threadShown ? 'thread' : draft ? 'draft' : null
  const writing = inFront === 'draft' || (activeId !== null && unfinished.split(' ').includes(activeId))

  return (
    <>
      <MarkStyles open={openThreads} activeId={activeId} hoverId={hoverId} />
      <div ref={layerRef} className="tp-comments-layer" aria-hidden={false}>
        {draftBoxes.map((rect, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: rectangles of one range have no identity
          <div key={index} className="tp-comment-draft-highlight" style={boxStyle(rect)} />
        ))}
        {mode === 'margin' ? (
          <MarginCards
            threads={openThreads}
            anchors={anchors}
            activeId={activeId}
            draft={draft}
            draftAnchor={draftAnchor}
            context={context}
            tick={tick}
          />
        ) : (
          <GutterBadges threads={openThreads} anchors={anchors} />
        )}
        {mode === 'popover' ? (
          <AnchoredPopover
            // With the panel open the active thread is shown there; a popover would repeat it.
            anchor={
              inFront === 'thread' ? (anchors.get(activeThread!.id) ?? null) : inFront === 'draft' ? draftAnchor : null
            }
            stays={writing}
            onClose={close}
          >
            {inFront === 'thread' ? (
              <ThreadPane thread={activeThread!} context={context} editor={editor} />
            ) : draft ? (
              <DraftComposer draft={draft} />
            ) : null}
          </AnchoredPopover>
        ) : null}
        {!env.canEdit && env.canComment && !draft ? <SelectionCommentButton layer={layerRef} /> : null}
      </div>
      {mode === 'drawer' ? (
        <Drawer
          opened={inFront !== null}
          onClose={close}
          withCloseButton={inFront === 'thread' || !typed}
          position="bottom"
          size="auto"
          title={t('editor.comments.title')}
          classNames={{ content: 'tp-comments-drawer' }}
        >
          {inFront === 'thread' ? (
            <ThreadPane thread={activeThread!} context={context} editor={editor} />
          ) : draft ? (
            <DraftComposer draft={draft} />
          ) : null}
        </Drawer>
      ) : null}
    </>
  )
}

function ThreadPane({
  thread,
  context,
  editor,
}: {
  thread: CommentThread
  context: ThreadContext
  editor: BrowserEditor
}) {
  const root = editor.domElement
  const missing = thread.quote !== null && !!root && markElements(root, thread.id).length === 0
  return (
    <ThreadView
      thread={thread}
      context={context}
      passageMissing={missing}
      onQuoteClick={() => root && scrollToThread(root, thread)}
    />
  )
}

/** Cards in the margin, aligned with their passages without overlapping. */
function MarginCards(props: {
  threads: CommentThread[]
  anchors: Map<string, Box>
  activeId: string | null
  draft: Draft | null
  draftAnchor: Box | null
  context: ThreadContext
  tick: number
}) {
  const { editor } = useEditorEnv()
  const store = commentsStore(editor)
  const refs = useRef(new Map<string, HTMLDivElement>())
  const [tops, setTops] = useState<Map<string, number>>(new Map())
  const DRAFT = '\u0000draft'
  const placed = props.threads.filter((thread) => props.anchors.has(thread.id))

  // Runs after every render on purpose (no dependency list): heights change with every render of the cards.
  useLayoutEffect(() => {
    const slots = placed.map((thread) => ({
      id: thread.id,
      anchor: props.anchors.get(thread.id)!.top,
      height: refs.current.get(thread.id)?.offsetHeight ?? 80,
    }))
    if (props.draft && props.draftAnchor)
      slots.push({ id: DRAFT, anchor: props.draftAnchor.top, height: refs.current.get(DRAFT)?.offsetHeight ?? 120 })
    const next = layoutCards(slots, props.draft ? DRAFT : props.activeId)
    setTops((previous) => (sameTops(previous, next) ? previous : next))
  })

  const setRef = (id: string) => (element: HTMLDivElement | null) => {
    if (element) refs.current.set(id, element)
    else refs.current.delete(id)
  }
  const root = editor.domElement
  return (
    <div className="tp-comments-margin" style={{ width: MARGIN_CARD_WIDTH, marginInlineStart: MARGIN_GAP }}>
      {props.draft && props.draftAnchor ? (
        <Paper
          ref={setRef(DRAFT)}
          className="tp-comments-card"
          data-active="true"
          shadow="md"
          style={{ top: tops.get(DRAFT) ?? props.draftAnchor.top }}
        >
          <DraftComposer draft={props.draft} />
        </Paper>
      ) : null}
      {placed.map((thread) => {
        const active = thread.id === props.activeId
        return (
          <Paper
            key={thread.id}
            ref={setRef(thread.id)}
            className="tp-comments-card"
            data-active={active || undefined}
            shadow={active ? 'md' : 'xs'}
            style={{ top: tops.get(thread.id) ?? props.anchors.get(thread.id)!.top }}
            onMouseEnter={() => store.setState({ hoverThreadId: thread.id })}
            onMouseLeave={() => store.setState({ hoverThreadId: null })}
          >
            <ThreadView
              thread={thread}
              context={props.context}
              collapsed={!active}
              onActivate={() => selectThread(store, thread.id)}
              onQuoteClick={() => root && scrollToThread(root, thread)}
            />
          </Paper>
        )
      })}
    </div>
  )
}

/** Small buttons at the right edge of the text that show where threads are when there is no margin for cards. */
function GutterBadges({ threads, anchors }: { threads: CommentThread[]; anchors: Map<string, Box> }) {
  const { t } = useTranslation()
  const { editor } = useEditorEnv()
  const store = commentsStore(editor)
  const rows = new Map<number, string[]>()
  for (const thread of threads) {
    const anchor = anchors.get(thread.id)
    if (!anchor) continue
    // Threads on the same line share one button.
    const row = Math.round(anchor.top / 12) * 12
    rows.set(row, [...(rows.get(row) ?? []), thread.id])
  }
  return (
    <>
      {[...rows].map(([top, ids]) => (
        <UnstyledButton
          key={ids[0]}
          className="tp-comment-badge"
          style={{ top }}
          onClick={() => selectThread(store, ids[0]!)}
          aria-label={t('editor.comments.showComments', { count: ids.length })}
          data-testid="comment-badge"
        >
          <MessageSquareText size={14} />
          {ids.length > 1 ? <span>{ids.length}</span> : null}
        </UnstyledButton>
      ))}
    </>
  )
}

/** A window at a place in the text. It hides when that place is scrolled away, but not while somebody writes in it. */
function AnchoredPopover({
  anchor,
  stays,
  onClose,
  children,
}: {
  anchor: Box | null
  stays: boolean
  onClose: () => void
  children: React.ReactNode
}) {
  const { t } = useTranslation()
  return (
    <Popover
      opened={anchor !== null}
      onChange={(opened) => {
        if (!opened) onClose()
      }}
      onClose={onClose}
      position="bottom-start"
      width={340}
      shadow="lg"
      withinPortal
      {...(stays ? staysInView : {})}
      trapFocus={false}
      closeOnEscape
      // The target is only a place in the text, so it cannot name the dialog.
      withRoles={false}
    >
      <Popover.Target>
        <div className="tp-comment-popover-target" style={anchor ? boxStyle(anchor) : { display: 'none' }} />
      </Popover.Target>
      <Popover.Dropdown
        className="tp-comments-popover"
        role="dialog"
        aria-label={t('editor.comments.title')}
        data-testid="comment-popover"
      >
        {children}
      </Popover.Dropdown>
    </Popover>
  )
}

/** In a read-only page, people with the role `comment` get a button at their selection, since no toolbar shows. */
function SelectionCommentButton({ layer }: { layer: React.RefObject<HTMLDivElement | null> }) {
  const { t } = useTranslation()
  const { editor } = useEditorEnv()
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null)
  useEffect(() => {
    const update = () => {
      const root = editor.domElement
      const selection = window.getSelection()
      const base = layer.current?.getBoundingClientRect()
      if (!root || !base || !selection || selection.isCollapsed || selection.rangeCount === 0) return setPosition(null)
      const range = selection.getRangeAt(0)
      if (!root.contains(range.commonAncestorContainer)) return setPosition(null)
      const rects = [...range.getClientRects()].filter((rect) => rect.width > 0)
      const first = rects[0]
      if (!first) return setPosition(null)
      setPosition({ top: first.top - base.top - 40, left: first.left - base.left })
    }
    document.addEventListener('selectionchange', update)
    return () => document.removeEventListener('selectionchange', update)
  }, [editor, layer])
  if (!position) return null
  return (
    <Button
      className="tp-comment-selection-button"
      size="compact-sm"
      leftSection={<MessageSquarePlus size={14} />}
      style={{ top: Math.max(0, position.top), left: Math.max(0, position.left) }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => startPassageComment(editor, commentsStore(editor), t)}
      data-testid="comment-selection-button"
    >
      {t('editor.comments.comment')}
    </Button>
  )
}

/** Highlights the passages of open threads; resolved threads and marks without a thread stay plain text. */
function MarkStyles({
  open,
  activeId,
  hoverId,
}: {
  open: CommentThread[]
  activeId: string | null
  hoverId: string | null
}) {
  const selector = (id: string) => `.tp-editor .bn-thread-mark[data-bn-thread-id="${CSS.escape(id)}"]`
  const css = [
    open.length > 0 ? `${open.map((thread) => selector(thread.id)).join(',\n')} { ${MARK_OPEN} }` : '',
    hoverId ? `${selector(hoverId)} { ${MARK_STRONG} }` : '',
    activeId ? `${selector(activeId)} { ${MARK_STRONG} }` : '',
  ].join('\n')
  return <style data-testid="comment-mark-styles">{css}</style>
}

const MARK_OPEN =
  'background: var(--tp-comment-mark-bg); border-bottom: 2px solid var(--tp-comment-mark-line); cursor: pointer;'
const MARK_STRONG =
  'background: var(--tp-comment-mark-active-bg); border-bottom-color: var(--tp-comment-mark-active-line);'

/** Clicks and hovering on marked passages select threads; a click elsewhere in the text ends the selection. */
function useMarkInteractions(editor: BrowserEditor, open: CommentThread[], panelOpen: boolean) {
  const openIds = useMemo(() => new Set(open.map((thread) => thread.id)), [open])
  useEffect(() => {
    const root = editor.domElement
    if (!root) return
    const store = commentsStore(editor)
    const threadAt = (target: EventTarget | null) =>
      threadIdsAt(target instanceof Element ? target : null).find((id) => openIds.has(id)) ?? null
    const onClick = (event: MouseEvent) => {
      const id = threadAt(event.target)
      const state = store.getState()
      if (id) {
        selectThread(store, id)
        if (panelOpen)
          document
            .querySelector(`.tp-comments-panel [data-thread-id="${CSS.escape(id)}"]`)
            ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      } else if (state.activeThreadId && !window.getSelection()?.toString()) {
        store.setState({ activeThreadId: null })
      }
    }
    const onOver = (event: MouseEvent) => {
      const id = threadAt(event.target)
      if (store.getState().hoverThreadId !== id) store.setState({ hoverThreadId: id })
    }
    root.addEventListener('click', onClick)
    root.addEventListener('mouseover', onOver)
    return () => {
      root.removeEventListener('click', onClick)
      root.removeEventListener('mouseover', onOver)
    }
  }, [editor, openIds, panelOpen])
}

/** Ctrl+Alt+M (Cmd+Option+M) comments on the selection, also in a read-only page. */
function useCommentShortcut(editor: BrowserEditor, canComment: boolean) {
  const { t } = useTranslation()
  useEffect(() => {
    if (!canComment) return
    const onKey = (event: KeyboardEvent) => {
      const root = editor.domElement
      const store = commentsStore(editor)
      if (event.key === 'Escape' && (store.getState().activeThreadId || store.getState().draft)) {
        selectThread(store, null)
        return
      }
      if (!(event.ctrlKey || event.metaKey) || !event.altKey || event.code !== 'KeyM') return
      const anchor = window.getSelection()?.anchorNode
      if (!root || !anchor || !root.contains(anchor)) return
      event.preventDefault()
      startPassageComment(editor, store, t)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [editor, canComment, t])
}

/** After a change of the text that did not change the height of the page. */
const SETTLE_MS = 250

/**
 * A number that changes whenever something may have moved: when the height of the page or the size of the window
 * changes, at the next frame; after other changes of the text when nothing more has changed for a moment, so typing
 * does not measure every commented passage for every key. Changes of the text only count while `active`.
 */
function useLayoutTick(editor: BrowserEditor, active: boolean): number {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let frame = 0
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        setTick((value) => value + 1)
      })
    }
    let settling: ReturnType<typeof setTimeout> | undefined
    const settle = () => {
      clearTimeout(settling)
      settling = setTimeout(schedule, SETTLE_MS)
    }
    const stopChange = active ? editor.onChange(settle) : () => {}
    const root = editor.domElement
    const observer = new ResizeObserver(schedule)
    if (root) observer.observe(root)
    window.addEventListener('resize', schedule)
    // Fonts, images and diagrams load later and move the text.
    const timer = window.setTimeout(schedule, 500)
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
      clearTimeout(settling)
      stopChange()
      observer.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [editor, active])
  return tick
}

function draftRects(editor: BrowserEditor, draft: Draft | null): DOMRect[] {
  if (draft?.kind !== 'passage') return []
  const range = draft.range()
  return range ? rangeRects(editor, range.from, range.to) : []
}

function draftAnchorBox(editor: BrowserEditor, draft: Draft, rects: Box[], layer: HTMLDivElement | null): Box | null {
  if (draft.kind === 'passage') return rects[0] ?? null
  if (draft.kind !== 'block' || !layer || !editor.domElement) return null
  const element = anchorElement(editor.domElement, { id: '', blockId: draft.blockId })
  if (!element) return null
  const rect = element.getBoundingClientRect()
  const base = layer.getBoundingClientRect()
  return { top: rect.top - base.top, left: rect.left - base.left, width: rect.width, height: rect.height }
}

const boxStyle = (box: Box): CSSProperties => ({ top: box.top, left: box.left, width: box.width, height: box.height })

function sameBoxes(a: Map<string, Box>, b: Map<string, Box>): boolean {
  if (a.size !== b.size) return false
  for (const [id, box] of b) {
    const other = a.get(id)
    if (!other || Math.abs(other.top - box.top) > 0.5 || Math.abs(other.left - box.left) > 0.5) return false
    if (Math.abs(other.height - box.height) > 0.5 || Math.abs(other.width - box.width) > 0.5) return false
  }
  return true
}

function sameList(a: Box[], b: Box[]): boolean {
  return (
    a.length === b.length &&
    sameBoxes(new Map(a.map((x, i) => [String(i), x])), new Map(b.map((x, i) => [String(i), x])))
  )
}

function sameTops(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a.size !== b.size) return false
  for (const [id, top] of b) if (Math.abs((a.get(id) ?? Number.NaN) - top) > 0.5) return false
  return true
}
