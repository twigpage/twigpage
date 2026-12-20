import type {
  BlockNoteEditor,
  BlockSchema,
  createFileBlockConfig,
  InlineContentSchema,
  PartialBlock,
  StyleSchema,
} from '@blocknote/core'
import {
  AudioBlock,
  FileBlockWrapper,
  ImageBlock,
  type ReactCustomBlockRenderProps,
  useResolveUrl,
  VideoBlock,
} from '@blocknote/react'
import { ActionIcon, Button, Progress, Tooltip } from '@mantine/core'
import { AlertCircle, Download, Link2, Maximize2, RotateCcw, X } from 'lucide-react'
import { type ComponentProps, type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Modal } from '../../../lib/Modal.tsx'
import { addressOf } from './address.ts'
import { clearUpload, type UploadState, useUploadState } from './uploads.ts'
import { formatBytes, isPdf } from './validate.ts'
import './files.css'

type ImageProps = ComponentProps<typeof ImageBlock>
type VideoProps = ComponentProps<typeof VideoBlock>
type AudioProps = ComponentProps<typeof AudioBlock>
type FileProps = ReactCustomBlockRenderProps<typeof createFileBlockConfig>

/** Uploads again with the file kept from the failed attempt, then writes the result like BlockNote does. */
async function retryUpload<B extends BlockSchema, I extends InlineContentSchema, S extends StyleSchema>(
  editor: BlockNoteEditor<B, I, S>,
  blockId: string,
  file: File,
) {
  if (!editor.uploadFile) return
  const result = await editor.uploadFile(file, blockId)
  const update =
    typeof result === 'string' ? ({ props: { name: file.name, url: result } } as PartialBlock<B, I, S>) : result
  if (editor.getBlock(blockId)) editor.updateBlock(blockId, update)
}

/** Progress or the reason a file did not arrive, shown in place of the empty block. */
export function UploadStatus<B extends BlockSchema, I extends InlineContentSchema, S extends StyleSchema>({
  state,
  editor,
  blockId,
}: {
  state: UploadState
  editor: BlockNoteEditor<B, I, S>
  blockId: string
}) {
  const { t, i18n } = useTranslation()
  if (state.status === 'uploading') {
    const percent = Math.round(state.progress * 100)
    return (
      <div className="tp-upload" data-testid="upload-progress" contentEditable={false}>
        <span className="tp-upload-name">{t('editor.blocks.files.uploading', { name: state.name })}</span>
        <Progress value={percent} size="sm" aria-label={t('editor.blocks.files.progress', { percent })} />
      </div>
    )
  }
  const error = state.error
  const message =
    error.code === 'tooLarge'
      ? t('editor.blocks.files.errors.tooLarge', { max: formatBytes(error.maxBytes, i18n.language) })
      : error.code === 'empty'
        ? t('editor.blocks.files.errors.empty')
        : t(`editor.blocks.files.errors.${error.key}`)
  const canRetry = error.code === 'api' && error.key !== 'tooLarge' && error.key !== 'unsupportedType'
  return (
    <div className="tp-upload tp-upload-failed" role="alert" data-testid="upload-error" contentEditable={false}>
      <AlertCircle size={16} aria-hidden />
      <span className="tp-upload-name">
        {t('editor.blocks.files.failed', { name: state.name })} {message}
      </span>
      {canRetry ? (
        <Button
          size="compact-xs"
          variant="light"
          leftSection={<RotateCcw size={12} />}
          data-testid="upload-retry"
          onClick={() => {
            void retryUpload(editor, blockId, state.file).catch(() => {
              // The new failure is in the upload store and shown here again.
            })
          }}
        >
          {t('editor.blocks.files.retry')}
        </Button>
      ) : null}
      <Tooltip label={t('editor.blocks.files.dismiss')}>
        <ActionIcon
          size="sm"
          variant="subtle"
          color="gray"
          aria-label={t('editor.blocks.files.dismiss')}
          data-testid="upload-dismiss"
          onClick={() => clearUpload(blockId)}
        >
          <X size={14} />
        </ActionIcon>
      </Tooltip>
    </div>
  )
}

/** Wraps a BlockNote file block: the upload state replaces the block while a file is on its way or failed. */
function WithUpload<B extends BlockSchema, I extends InlineContentSchema, S extends StyleSchema>({
  blockId,
  editor,
  children,
}: {
  blockId: string
  editor: BlockNoteEditor<B, I, S>
  children: ReactNode
}) {
  const state = useUploadState(blockId)
  return (
    <div className="tp-file-block">
      {state ? <UploadStatus state={state} editor={editor} blockId={blockId} /> : null}
      {children}
    </div>
  )
}

/**
 * Pictures, films and sound on other websites, for example from an import or an agent. The server forbids the browser to
 * load them (content security policy), so the block says where the file is instead of showing a broken picture.
 */
function ForeignFile({ url, name, caption }: { url: string; name: string; caption: string }) {
  const { t } = useTranslation()
  return (
    <div className="tp-upload" contentEditable={false} data-testid="foreign-file">
      <Link2 size={16} aria-hidden />
      <span className="tp-upload-name">
        <a href={url} target="_blank" rel="noopener noreferrer nofollow">
          {caption || name || url}
        </a>{' '}
        {t('editor.blocks.files.foreign')}
      </span>
    </div>
  )
}

/**
 * The block with the address the browser can load. BlockNote finds it out itself, but puts the address in the document
 * (`tp-file:…`) on the page until then: the browser refuses it and shows a broken picture for a moment.
 */
function loadable<P extends { block: { props: { url: string } } }>(props: P): P {
  const { block } = props
  return { ...props, block: { ...block, props: { ...block.props, url: addressOf(block.props.url) } } }
}

const isForeign = (url: string): boolean => /^https?:\/\//i.test(url) && !url.startsWith(`${window.location.origin}/`)

export function ImageWithUpload(props: ImageProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const url = props.block.props.url
  const root = useRef<HTMLDivElement>(null)
  // BlockNote's picture has no option for this. The browser starts a download only after the script that put the
  // picture on the page has finished, so this is early enough: pictures far down the page are loaded when they come near.
  // biome-ignore lint/correctness/useExhaustiveDependencies: BlockNote creates the element when there is an address
  useLayoutEffect(() => {
    root.current?.querySelector('img')?.setAttribute('loading', 'lazy')
  }, [url])
  return (
    <WithUpload blockId={props.block.id} editor={props.editor}>
      <div className="tp-image" data-testid="image-block" ref={root}>
        {isForeign(url) ? <ForeignFile {...props.block.props} /> : <ImageBlock {...loadable(props)} />}
        {url && !isForeign(url) ? (
          <Tooltip label={t('editor.blocks.files.fullscreen')}>
            <ActionIcon
              className="tp-image-fullscreen-button"
              variant="default"
              size="sm"
              aria-label={t('editor.blocks.files.fullscreen')}
              data-testid="image-fullscreen-button"
              onClick={() => setOpen(true)}
            >
              <Maximize2 size={14} />
            </ActionIcon>
          </Tooltip>
        ) : null}
      </div>
      {open ? (
        <ImageViewer
          url={url}
          name={props.block.props.name}
          caption={props.block.props.caption}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </WithUpload>
  )
}

/** The picture on its own, as large as the screen allows. */
function ImageViewer({
  url,
  name,
  caption,
  onClose,
}: {
  url: string
  name: string
  caption: string
  onClose: () => void
}) {
  const { t } = useTranslation()
  const resolved = useResolveUrl(url)
  return (
    <Modal
      opened
      onClose={onClose}
      fullScreen
      title={caption || name || t('editor.blocks.files.image')}
      classNames={{ body: 'tp-image-viewer-body' }}
      data-testid="image-fullscreen"
    >
      {resolved.loadingState === 'loaded' ? (
        <img className="tp-image-viewer" src={resolved.downloadUrl} alt={caption || name} />
      ) : null}
    </Modal>
  )
}

export function VideoWithUpload(props: VideoProps) {
  return (
    <WithUpload blockId={props.block.id} editor={props.editor}>
      {isForeign(props.block.props.url) ? <ForeignFile {...props.block.props} /> : <VideoBlock {...loadable(props)} />}
    </WithUpload>
  )
}

export function AudioWithUpload(props: AudioProps) {
  return (
    <WithUpload blockId={props.block.id} editor={props.editor}>
      {isForeign(props.block.props.url) ? <ForeignFile {...props.block.props} /> : <AudioBlock {...loadable(props)} />}
    </WithUpload>
  )
}

/** A file: name, download, and for PDFs a preview in the page. */
export function FileWithUpload(props: FileProps) {
  const { url, name } = props.block.props
  return (
    <WithUpload blockId={props.block.id} editor={props.editor}>
      <FileBlockWrapper block={props.block} editor={props.editor} />
      {url && isPdf(name || url) ? <PdfPreview url={url} name={name} /> : null}
    </WithUpload>
  )
}

/**
 * Uses `<object>`: browsers show PDFs with their own viewer there, which sandboxed frames block. When a browser has
 * no viewer (most phones), the fallback offers the download.
 */
function PdfPreview({ url, name }: { url: string; name: string }) {
  const { t } = useTranslation()
  const resolved = useResolveUrl(url)
  if (resolved.loadingState !== 'loaded') return null
  const link = (
    <a
      className="tp-pdf-fallback"
      href={resolved.downloadUrl}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="pdf-open"
    >
      <Download size={14} aria-hidden /> {t('editor.blocks.files.openPdf', { name: name || 'PDF' })}
    </a>
  )
  // Without a built-in viewer (most phones) an empty frame would only take space; the link is enough.
  if (navigator.pdfViewerEnabled === false)
    return (
      <div className="tp-pdf" contentEditable={false}>
        {link}
      </div>
    )
  return (
    <div className="tp-pdf" contentEditable={false} data-testid="pdf-preview">
      <object data={resolved.downloadUrl} type="application/pdf" aria-label={name || t('editor.blocks.files.pdf')}>
        {link}
      </object>
    </div>
  )
}
