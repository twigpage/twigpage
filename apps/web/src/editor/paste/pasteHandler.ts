import type { BlockNoteEditorOptions } from '@blocknote/core'
import type { TwigpageSchema } from '@twigpage/schema/editor'
import { ownPageFromUrl } from '../menus/link/links.ts'
import { tellLostPictures } from './lostPictures.ts'
import { cleanedTransfer, needsNoCleaning } from './transfer.ts'

type PasteHandler = NonNullable<
  BlockNoteEditorOptions<
    TwigpageSchema['blockSchema'],
    TwigpageSchema['inlineContentSchema'],
    TwigpageSchema['styleSchema']
  >['pasteHandler']
>

/** A single address of one of our pages, alone on the clipboard. */
export function pastedPageTarget(text: string, origin: string) {
  const value = text.trim()
  if (!value || /\s/.test(value)) return null
  return ownPageFromUrl(value, origin)
}

/**
 * Paste: an address of one of our pages becomes a page mention; a copied picture is uploaded; HTML from other programs
 * is cleaned and then pasted through BlockNote's own handling (which understands Markdown, Office and spreadsheets). To
 * run that handling on what was chosen, the paste is dispatched again with a new clipboard.
 */
export const pasteHandler: PasteHandler = ({ event, editor, defaultPasteHandler }) => {
  const data = event.clipboardData
  if (!data) return defaultPasteHandler()
  if (needsNoCleaning(data)) return defaultPasteHandler()
  const origin = window.location.origin
  const inCode = editor.transact((tr) => tr.selection.$from.parent.type.spec.code === true)
  const selectionEmpty = editor.transact((tr) => tr.selection.empty)
  const target = !inCode && selectionEmpty ? pastedPageTarget(data.getData('text/plain'), origin) : null
  if (target) {
    editor.insertInlineContent([
      { type: 'pageMention', props: { pageId: target.pageId, blockId: target.blockId ?? '' } },
      ' ',
    ])
    return true
  }

  const cleaned = inCode ? null : cleanedTransfer(data, origin)
  if (!cleaned) return defaultPasteHandler()
  if (cleaned.lostPictures) tellLostPictures()
  const again = new ClipboardEvent('paste', { clipboardData: cleaned.data, bubbles: true, cancelable: true })
  editor.prosemirrorView?.dom.dispatchEvent(again)
  return true
}
