import type { ReactCustomBlockRenderProps } from '@blocknote/react'
import { ActionIcon, Button, Group, Stack, Textarea, TextInput, Tooltip } from '@mantine/core'
import type { bookmarkConfig } from '@twigpage/schema/editor'
import { ExternalLink, Link2, Pencil } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { hostOf, normaliseBookmarkUrl } from './url.ts'
import './bookmark.css'

type Props = ReactCustomBlockRenderProps<typeof bookmarkConfig>

/**
 * A link shown as a card. The person types address and title; nothing is fetched from the address, so reading a page
 * never contacts other hosts.
 */
export function Bookmark({ block, editor }: Props) {
  const { t } = useTranslation()
  const editable = editor.isEditable
  const [editing, setEditing] = useState(false)
  const { url, title, description } = block.props
  if (!url || editing) {
    if (!editable)
      return (
        <div className="tp-block-card-empty" contentEditable={false}>
          <Link2 size={16} />
          {t('editor.blocks.bookmark.emptyReadOnly')}
        </div>
      )
    return (
      <BookmarkForm
        initial={block.props}
        onCancel={url ? () => setEditing(false) : undefined}
        onSave={(props) => {
          editor.updateBlock(block, { props })
          setEditing(false)
        }}
      />
    )
  }
  return (
    <div className="tp-block-card tp-bookmark" contentEditable={false} data-testid="bookmark">
      <a className="tp-bookmark-link" href={url} target="_blank" rel="noopener noreferrer nofollow">
        <span className="tp-bookmark-title">{title || hostOf(url)}</span>
        {description ? <span className="tp-bookmark-description">{description}</span> : null}
        <span className="tp-bookmark-url">
          <ExternalLink size={12} aria-hidden />
          {hostOf(url)}
        </span>
      </a>
      {editable ? (
        <Tooltip label={t('editor.blocks.bookmark.edit')}>
          <ActionIcon
            className="tp-bookmark-edit"
            variant="subtle"
            color="gray"
            size="sm"
            aria-label={t('editor.blocks.bookmark.edit')}
            onClick={() => setEditing(true)}
            data-testid="bookmark-edit"
          >
            <Pencil size={14} />
          </ActionIcon>
        </Tooltip>
      ) : null}
    </div>
  )
}

function BookmarkForm({
  initial,
  onSave,
  onCancel,
}: {
  initial: { url: string; title: string; description: string }
  onSave: (props: { url: string; title: string; description: string }) => void
  onCancel: (() => void) | undefined
}) {
  const { t } = useTranslation()
  const [url, setUrl] = useState(initial.url)
  const [title, setTitle] = useState(initial.title)
  const [description, setDescription] = useState(initial.description)
  const [error, setError] = useState<string | null>(null)
  const submit = () => {
    const normalised = normaliseBookmarkUrl(url)
    if (!normalised) {
      setError(t('editor.blocks.bookmark.invalid'))
      return
    }
    onSave({ url: normalised, title: title.trim(), description: description.trim() })
  }
  return (
    <form
      className="tp-block-card tp-bookmark-form"
      contentEditable={false}
      data-testid="bookmark-form"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <Stack gap={8}>
        <TextInput
          size="xs"
          label={t('editor.blocks.bookmark.url')}
          placeholder="https://example.com/"
          value={url}
          error={error}
          onChange={(event) => {
            setUrl(event.currentTarget.value)
            setError(null)
          }}
          data-testid="bookmark-url"
          autoFocus
        />
        <TextInput
          size="xs"
          label={t('editor.blocks.bookmark.title')}
          value={title}
          onChange={(event) => setTitle(event.currentTarget.value)}
          data-testid="bookmark-title"
        />
        <Textarea
          size="xs"
          label={t('editor.blocks.bookmark.description')}
          autosize
          minRows={1}
          maxRows={4}
          value={description}
          onChange={(event) => setDescription(event.currentTarget.value)}
          data-testid="bookmark-description"
        />
        <Group justify="flex-end" gap="xs">
          {onCancel ? (
            <Button size="xs" variant="default" onClick={onCancel}>
              {t('editor.blocks.cancel')}
            </Button>
          ) : null}
          <Button size="xs" type="submit" data-testid="bookmark-save">
            {t('editor.blocks.save')}
          </Button>
        </Group>
      </Stack>
    </form>
  )
}
