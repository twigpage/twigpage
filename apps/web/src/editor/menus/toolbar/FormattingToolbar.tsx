import {
  BasicTextStyleButton,
  BlockTypeSelect,
  ColorStyleButton,
  CreateLinkButton,
  FileCaptionButton,
  FileDeleteButton,
  FileDownloadButton,
  FileRenameButton,
  FormattingToolbar,
  FormattingToolbarController,
  type FormattingToolbarProps,
  NestBlockButton,
  TextAlignButton,
  UnnestBlockButton,
  useComponentsContext,
} from '@blocknote/react'
import { MessageSquarePlus } from 'lucide-react'
import { useLayoutEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useCommentActions } from '../../comments/index.tsx'
import { useEditorEnv } from '../../context.tsx'
import { setUpToolbar } from '../blockKeys.ts'
import { turnIntoItems } from '../blockTypes.tsx'
import { ReplaceFileButton } from '../files/FilePanel.tsx'

function CommentButton() {
  const components = useComponentsContext()!
  const { t } = useTranslation()
  const comments = useCommentActions()
  if (!comments.available) return null
  return (
    <components.FormattingToolbar.Button
      className="bn-button"
      label={t('editor.menus.toolbar.comment')}
      mainTooltip={t('editor.menus.toolbar.comment')}
      icon={<MessageSquarePlus size={18} />}
      onClick={() => comments.startPassageComment()}
    />
  )
}

function TwigpageFormattingToolbar(props: FormattingToolbarProps) {
  const { editor } = useEditorEnv()
  const { t } = useTranslation()
  const items = useMemo(() => turnIntoItems(editor, t), [editor, t])
  useLayoutEffect(() => setUpToolbar(editor, t('editor.menus.toolbar.label')), [editor, t])
  return (
    <FormattingToolbar {...props}>
      <BlockTypeSelect key="blockTypeSelect" items={items} />
      <FileCaptionButton key="fileCaptionButton" />
      <ReplaceFileButton key="replaceFileButton" />
      <FileRenameButton key="fileRenameButton" />
      <FileDeleteButton key="fileDeleteButton" />
      <FileDownloadButton key="fileDownloadButton" />
      <BasicTextStyleButton basicTextStyle="bold" key="boldStyleButton" />
      <BasicTextStyleButton basicTextStyle="italic" key="italicStyleButton" />
      <BasicTextStyleButton basicTextStyle="underline" key="underlineStyleButton" />
      <BasicTextStyleButton basicTextStyle="strike" key="strikeStyleButton" />
      <BasicTextStyleButton basicTextStyle="code" key="codeStyleButton" />
      <ColorStyleButton key="colorStyleButton" />
      <CreateLinkButton key="createLinkButton" />
      <TextAlignButton textAlignment="left" key="textAlignLeftButton" />
      <TextAlignButton textAlignment="center" key="textAlignCenterButton" />
      <TextAlignButton textAlignment="right" key="textAlignRightButton" />
      <NestBlockButton key="nestBlockButton" />
      <UnnestBlockButton key="unnestBlockButton" />
      <CommentButton key="commentButton" />
    </FormattingToolbar>
  )
}

/** Floating toolbar for selected text; on touch devices BlockNote pins it above the keyboard instead. */
export function TwigpageFormattingToolbarController() {
  return <FormattingToolbarController formattingToolbar={TwigpageFormattingToolbar} />
}
