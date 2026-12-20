import {
  FilePanel,
  type FilePanelProps,
  UploadTab,
  useBlockNoteEditor,
  useComponentsContext,
  useDictionary,
  useEditorState,
  usePortalElement,
} from '@blocknote/react'
import { ImagePlus } from 'lucide-react'
import { useEditorEnv } from '../../context.tsx'

const noop = () => {}

/**
 * Where the file of a block comes from. BlockNote also offers an address for pictures, films and sound, but a page
 * loads nothing from other websites (content security policy), so nobody would see them. A file block only links to
 * its address, which works.
 */
export function TwigpageFilePanel({ blockId }: FilePanelProps) {
  const { editor } = useEditorEnv()
  const dictionary = useDictionary()
  if (editor.getBlock(blockId)?.type === 'file') return <FilePanel blockId={blockId} />
  // The block itself shows the progress of the upload.
  const upload = <UploadTab blockId={blockId} setLoading={noop} />
  return <FilePanel blockId={blockId} tabs={[{ name: dictionary.file_panel.upload.title, tabPanel: upload }]} />
}

/** BlockNote's button for another file, with our panel in it. */
export function ReplaceFileButton() {
  const editor = useBlockNoteEditor()
  const Components = useComponentsContext()!
  const portalElement = usePortalElement()
  const tooltips: Record<string, string | undefined> = useDictionary().formatting_toolbar.file_replace.tooltip
  const block = useEditorState({
    editor,
    selector: ({ editor }) => {
      if (!editor.isEditable) return null
      const selected = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block]
      const [only] = selected
      return selected.length === 1 && only && 'url' in only.props ? { id: only.id, type: only.type as string } : null
    },
    equalityFn: (a, b) => a?.id === b?.id && a?.type === b?.type,
  })
  if (!block) return null
  const label = tooltips[block.type] ?? tooltips['file'] ?? ''
  return (
    <Components.Generic.Popover.Root
      onOpenChange={(open: boolean) => {
        if (!open) editor.focus()
      }}
      portalElement={portalElement}
    >
      <Components.Generic.Popover.Trigger>
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button"
          mainTooltip={label}
          label={label}
          icon={<ImagePlus size={18} />}
        />
      </Components.Generic.Popover.Trigger>
      <Components.Generic.Popover.Content className="bn-popover-content bn-panel-popover" variant="panel-popover">
        <TwigpageFilePanel blockId={block.id} />
      </Components.Generic.Popover.Content>
    </Components.Generic.Popover.Root>
  )
}
