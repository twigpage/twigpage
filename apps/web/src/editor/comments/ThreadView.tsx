import { ActionIcon, Avatar, Badge, Button, Group, Menu, Popover, Text, Tooltip, UnstyledButton } from '@mantine/core'
import type { Comment, CommentThread, Role, UserRef } from '@twigpage/schema/api'
import { roleAtLeast } from '@twigpage/schema/api'
import { Check, MoreHorizontal, Pencil, RotateCcw, SmilePlus, Trash2 } from 'lucide-react'
import { type MouseEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Modal } from '../../lib/Modal.tsx'
import { useTime } from '../../lib/time.ts'
import { initials } from '../chrome/EditorHeader.tsx'
import { colorOf } from '../collab/presence.ts'
import { CommentBody } from './Body.tsx'
import { plainExcerpt } from './body.ts'
import { Composer } from './Composer.tsx'
import type { ThreadActions } from './data.ts'
import { hasDraft, keepDraft, useHasDraft, useThreadHasDraft } from './drafts.ts'
import { fireAndShow, withFeedback } from './feedback.ts'
import { deletesThread, hasReacted } from './threads.ts'

export const REACTIONS = ['👍', '❤️', '😄', '🎉', '👀', '✅'] as const

export interface ThreadContext {
  pageId: string
  me: UserRef
  role: Role
  canComment: boolean
  actions: ThreadActions
  people: ReadonlyMap<string, string>
}

interface ThreadViewProps {
  thread: CommentThread
  context: ThreadContext
  /** Collapsed shows the first comment only, for cards beside the text that are not selected. */
  collapsed?: boolean
  /** The marked passage is no longer in the document. */
  passageMissing?: boolean
  onActivate?: () => void
  onQuoteClick?: () => void
}

export function ThreadView({ thread, context, collapsed, passageMissing, onActivate, onQuoteClick }: ThreadViewProps) {
  const { t } = useTranslation()
  const resolved = thread.resolvedAt !== null
  const first = thread.comments[0]
  const replies = thread.comments.length - 1
  const unfinished = useThreadHasDraft(context.pageId, thread)
  const draftKey = `reply:${thread.id}` as const
  // Somebody may resolve the thread while a reply is being written.
  const answering = useHasDraft(context.pageId, draftKey)

  if (collapsed && first) {
    return (
      <UnstyledButton
        className="tp-thread tp-thread-collapsed"
        onClick={onActivate}
        data-testid="comment-thread"
        data-thread-id={thread.id}
        data-collapsed="true"
      >
        <AuthorLine comment={first} />
        <Text size="sm" lineClamp={3} className="tp-thread-excerpt">
          {first.body === null ? t('editor.comments.deleted') : plainExcerpt(first.body, 300)}
        </Text>
        {replies > 0 ? (
          <Text size="xs" c="dimmed" mt={4}>
            {t('editor.comments.replies', { count: replies })}
          </Text>
        ) : null}
        {unfinished ? (
          <Text size="xs" c="orange" mt={4} data-testid="comment-unfinished">
            {t('editor.comments.unfinished')}
          </Text>
        ) : null}
      </UnstyledButton>
    )
  }

  return (
    // The card reacts to clicks anywhere to become the selected thread; the controls inside work with the keyboard.
    // biome-ignore lint/a11y/noStaticElementInteractions: see above
    // biome-ignore lint/a11y/useKeyWithClickEvents: see above
    <div
      className="tp-thread"
      data-resolved={resolved || undefined}
      data-testid="comment-thread"
      data-thread-id={thread.id}
      onClick={onActivate}
    >
      <Group justify="space-between" align="flex-start" gap={6} wrap="nowrap" mb={thread.quote ? 6 : 0}>
        {thread.quote ? (
          <UnstyledButton
            className="tp-thread-quote"
            onClick={(event: MouseEvent) => {
              event.stopPropagation()
              onQuoteClick?.()
            }}
            data-testid="comment-thread-quote"
          >
            <Text
              size="xs"
              lineClamp={2}
              c={passageMissing ? 'dimmed' : undefined}
              td={passageMissing ? 'line-through' : undefined}
            >
              {thread.quote}
            </Text>
          </UnstyledButton>
        ) : (
          <Text size="xs" c="dimmed" className="tp-thread-scope">
            {thread.blockId ? t('editor.comments.onBlock') : t('editor.comments.onPage')}
          </Text>
        )}
        {context.canComment ? (
          <Tooltip label={resolved ? t('editor.comments.reopen') : t('editor.comments.resolve')}>
            <ActionIcon
              size="sm"
              variant="subtle"
              color={resolved ? 'gray' : 'green'}
              aria-label={resolved ? t('editor.comments.reopen') : t('editor.comments.resolve')}
              onClick={(event) => {
                event.stopPropagation()
                fireAndShow(t, () => context.actions.setResolved(thread.id, !resolved))
              }}
              data-testid={resolved ? 'comment-reopen' : 'comment-resolve'}
            >
              {resolved ? <RotateCcw size={15} /> : <Check size={16} />}
            </ActionIcon>
          </Tooltip>
        ) : null}
      </Group>
      {passageMissing ? (
        <Text size="xs" c="dimmed" mb={6}>
          {t('editor.comments.passageMissing')}
        </Text>
      ) : null}
      <div className="tp-thread-comments">
        {thread.comments.map((comment) => (
          <CommentItem key={comment.id} comment={comment} thread={thread} context={context} />
        ))}
      </div>
      {resolved ? (
        <Text size="xs" c="dimmed" mt={8} data-testid="comment-resolved-by">
          {thread.resolvedBy
            ? t('editor.comments.resolvedBy', { name: thread.resolvedBy.name })
            : t('editor.comments.resolvedHidden')}
        </Text>
      ) : null}
      {context.canComment && (!resolved || answering) ? (
        // Clicks inside the reply field must not re-select (and re-render) the thread.
        // biome-ignore lint/a11y/noStaticElementInteractions: only stops the click from bubbling
        // biome-ignore lint/a11y/useKeyWithClickEvents: only stops the click from bubbling
        <div className="tp-thread-reply" onClick={(event) => event.stopPropagation()}>
          <Composer
            pageId={context.pageId}
            draftKey={draftKey}
            quiet
            placeholder={t('editor.comments.placeholderReply')}
            submitLabel={t('editor.comments.sendReply')}
            onSubmit={(body) => withFeedback(t, () => context.actions.reply(thread.id, body))}
            testId="comment-reply"
          />
        </div>
      ) : null}
    </div>
  )
}

function AuthorLine({ comment, extra }: { comment: Comment; extra?: React.ReactNode }) {
  const { t } = useTranslation()
  const time = useTime()
  const user = comment.author.user
  const name = user?.name ?? t('editor.comments.unknownAuthor')
  return (
    <Group gap={8} wrap="nowrap" className="tp-comment-author">
      <Avatar
        size={24}
        radius="xl"
        src={user?.avatarUrl ?? null}
        alt=""
        styles={{
          placeholder: { background: user ? colorOf(user.id) : 'var(--mantine-color-gray-5)', color: 'white' },
        }}
      >
        {initials(name)}
      </Avatar>
      <Text size="sm" fw={600} truncate className="tp-comment-name">
        {name}
      </Text>
      {comment.author.agent ? (
        <Badge size="xs" variant="light" color="grape">
          {t('editor.comments.agent')}
        </Badge>
      ) : null}
      <Tooltip label={time.date(comment.createdAt, true)}>
        <Text size="xs" c="dimmed" style={{ whiteSpace: 'nowrap' }}>
          {time.relative(comment.createdAt)}
          {comment.editedAt ? ` · ${t('editor.comments.edited')}` : ''}
        </Text>
      </Tooltip>
      {extra}
    </Group>
  )
}

function CommentItem({
  comment,
  thread,
  context,
}: {
  comment: Comment
  thread: CommentThread
  context: ThreadContext
}) {
  const { t } = useTranslation()
  const draftKey = `edit:${comment.id}` as const
  // A change that was started before goes on when the comment is shown again.
  const [editing, setEditing] = useState(() => hasDraft(context.pageId, draftKey))
  const [confirming, setConfirming] = useState(false)
  const own = comment.author.user?.id === context.me.id
  const deleted = comment.body === null
  const canEdit = own && !deleted && context.canComment
  const canDelete = !deleted && context.canComment && (own || roleAtLeast(context.role, 'full'))
  const menu =
    canEdit || canDelete ? (
      <Menu position="bottom-end" withinPortal>
        <Menu.Target>
          <ActionIcon
            size="sm"
            variant="subtle"
            color="gray"
            ml="auto"
            aria-label={t('editor.comments.actions')}
            className="tp-comment-menu"
            onClick={(event) => event.stopPropagation()}
            data-testid="comment-menu"
          >
            <MoreHorizontal size={15} />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown onClick={(event) => event.stopPropagation()}>
          {canEdit ? (
            <Menu.Item leftSection={<Pencil size={14} />} onClick={() => setEditing(true)} data-testid="comment-edit">
              {t('editor.comments.edit')}
            </Menu.Item>
          ) : null}
          {canDelete ? (
            <Menu.Item
              color="red"
              leftSection={<Trash2 size={14} />}
              onClick={() => setConfirming(true)}
              data-testid="comment-delete"
            >
              {t('editor.comments.delete')}
            </Menu.Item>
          ) : null}
        </Menu.Dropdown>
      </Menu>
    ) : null

  return (
    <div className="tp-comment" data-testid="comment" data-comment-id={comment.id}>
      <AuthorLine comment={comment} extra={menu} />
      <div className="tp-comment-content">
        {deleted ? (
          <Text size="sm" c="dimmed" fs="italic">
            {t('editor.comments.deleted')}
          </Text>
        ) : editing ? (
          // biome-ignore lint/a11y/noStaticElementInteractions: only stops the click from bubbling
          // biome-ignore lint/a11y/useKeyWithClickEvents: only stops the click from bubbling
          <div onClick={(event) => event.stopPropagation()}>
            <Composer
              pageId={context.pageId}
              draftKey={draftKey}
              autoFocus
              initialBody={comment.body ?? ''}
              placeholder={t('editor.comments.placeholderReply')}
              submitLabel={t('editor.comments.save')}
              onCancel={() => setEditing(false)}
              onSubmit={async (body) => {
                await withFeedback(t, () => context.actions.edit(comment.id, body))
                setEditing(false)
              }}
              testId="comment-edit-composer"
            />
          </div>
        ) : (
          <CommentBody body={comment.body ?? ''} />
        )}
        {!deleted && !editing ? <Reactions comment={comment} context={context} /> : null}
      </div>
      <Modal
        opened={confirming}
        onClose={() => setConfirming(false)}
        title={t('editor.comments.deleteTitle')}
        size="sm"
        centered
      >
        <Text size="sm">
          {deletesThread(thread, comment.id) ? t('editor.comments.deleteThreadText') : t('editor.comments.deleteText')}
        </Text>
        <Group justify="flex-end" mt="md" gap="xs">
          <Button variant="default" onClick={() => setConfirming(false)}>
            {t('editor.comments.cancel')}
          </Button>
          <Button
            color="red"
            onClick={() => {
              setConfirming(false)
              keepDraft(context.pageId, draftKey, null)
              fireAndShow(t, () => context.actions.remove(comment.id))
            }}
            data-testid="comment-delete-confirm"
          >
            {t('editor.comments.delete')}
          </Button>
        </Group>
      </Modal>
    </div>
  )
}

function Reactions({ comment, context }: { comment: Comment; context: ThreadContext }) {
  const { t } = useTranslation()
  const [picker, setPicker] = useState(false)
  const toggle = (emoji: string) =>
    fireAndShow(t, () => context.actions.react(comment.id, emoji, !hasReacted(comment, emoji, context.me.id)))
  const names = (userIds: string[]) =>
    userIds.map((id) => context.people.get(id) ?? t('editor.comments.someone')).join(', ')
  if (comment.reactions.length === 0 && !context.canComment) return null
  return (
    <Group gap={4} mt={4} className="tp-reactions" onClick={(event) => event.stopPropagation()}>
      {comment.reactions.map((reaction) => {
        const mine = reaction.userIds.includes(context.me.id)
        return (
          <Tooltip
            key={reaction.emoji}
            label={t('editor.comments.reactedBy', { names: names(reaction.userIds), emoji: reaction.emoji })}
          >
            <UnstyledButton
              className="tp-reaction"
              data-mine={mine || undefined}
              aria-pressed={mine}
              disabled={!context.canComment}
              onClick={() => toggle(reaction.emoji)}
              data-testid="comment-reaction"
              data-emoji={reaction.emoji}
            >
              <span aria-hidden="true">{reaction.emoji}</span>
              <span className="tp-reaction-count">{reaction.userIds.length}</span>
            </UnstyledButton>
          </Tooltip>
        )
      })}
      {context.canComment ? (
        <Popover opened={picker} onChange={setPicker} position="top" withinPortal shadow="md">
          <Popover.Target>
            <ActionIcon
              size="sm"
              variant="subtle"
              color="gray"
              radius="xl"
              aria-label={t('editor.comments.addReaction')}
              className="tp-reaction-add"
              onClick={() => setPicker((open) => !open)}
              data-testid="comment-add-reaction"
            >
              <SmilePlus size={14} />
            </ActionIcon>
          </Popover.Target>
          <Popover.Dropdown p={4}>
            <Group gap={2}>
              {REACTIONS.map((emoji) => (
                <UnstyledButton
                  key={emoji}
                  className="tp-reaction-choice"
                  aria-label={emoji}
                  onClick={() => {
                    setPicker(false)
                    toggle(emoji)
                  }}
                  data-testid="comment-reaction-choice"
                >
                  {emoji}
                </UnstyledButton>
              ))}
            </Group>
          </Popover.Dropdown>
        </Popover>
      ) : null}
    </Group>
  )
}
