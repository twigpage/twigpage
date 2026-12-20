import { trackPosition } from '@blocknote/core'
import type { BrowserEditor } from '../schema.ts'

type PMNode = BrowserEditor['prosemirrorState']['doc']

/** What the server needs to mark a passage: the block, the text, and which occurrence of the text in the block. */
export interface PassageRef {
  blockId: string
  text: string
  occurrence: number
}

export const MAX_PASSAGE = 5000

/** Stands for a mention or other inline object in block text, as on the server, so a search cannot span it. */
export const OBJECT_CHAR = '\uFFFC'

/**
 * Which occurrence of `text` in `blockText` starts at `offset`, counting overlapping matches from the start, exactly
 * like the server when it looks for the passage. Null if the text does not start there.
 */
export function occurrenceAt(blockText: string, text: string, offset: number): number | null {
  if (!text || blockText.slice(offset, offset + text.length) !== text) return null
  let count = 0
  for (let at = blockText.indexOf(text); at !== -1 && at < offset; at = blockText.indexOf(text, at + 1)) count++
  return count
}

/** Removes surrounding white space from a selected range of text and moves the start accordingly. */
export function trimRange(text: string, offset: number): { text: string; offset: number } {
  const leading = text.length - text.trimStart().length
  return { text: text.trim(), offset: offset + leading }
}

/**
 * The passage of a selection (counted like `inlineText` in apps/server/src/docs/passages.ts) between two document positions. The selection is limited to the block where it starts;
 * across blocks the rest is left out. Null if nothing commentable is selected.
 */
export function passageFromRange(doc: PMNode, from: number, to: number): PassageRef | null {
  if (to <= from) return null
  const $from = doc.resolve(from)
  let depth = $from.depth
  while (depth > 0 && $from.node(depth).type.name !== 'blockContainer') depth--
  if (depth === 0) return null
  const container = $from.node(depth)
  const blockId = container.attrs['id'] as string | undefined
  const content = container.firstChild
  if (!blockId || !content?.isTextblock) return null
  const contentStart = $from.start(depth) + 1
  const contentEnd = contentStart + content.content.size
  if (from < contentStart) return null
  const end = Math.min(to, contentEnd)
  if (end <= from) return null
  const blockText = doc.textBetween(contentStart, contentEnd, undefined, OBJECT_CHAR)
  const raw = doc.textBetween(from, end, undefined, OBJECT_CHAR)
  const offset = doc.textBetween(contentStart, from, undefined, OBJECT_CHAR).length
  const trimmed = trimRange(raw, offset)
  if (!trimmed.text || trimmed.text.length > MAX_PASSAGE) return null
  const occurrence = occurrenceAt(blockText, trimmed.text, trimmed.offset)
  if (occurrence === null) return null
  return { blockId, text: trimmed.text, occurrence }
}

export interface Range {
  from: number
  to: number
}

/** A passage that moves with the text around it, also when others change it. Null once nothing of it is left. */
export type LiveRange = () => Range | null

export function liveRange(editor: BrowserEditor, { from, to }: Range): LiveRange {
  // Both hold on to the characters of the passage, so that text added beside it stays outside.
  const start = trackPosition(editor, from, 'right')
  const end = trackPosition(editor, to, 'left')
  return () => {
    try {
      const now = { from: start(), to: end() }
      return now.from < now.to ? now : null
    } catch {
      // How the library says that the place does not exist any more.
      return null
    }
  }
}

/** Where a passage is in the document, the reverse of `passageFromRange`. Null if it is not there any more. */
export function rangeOfPassage(doc: PMNode, { blockId, text, occurrence }: PassageRef): Range | null {
  let range: Range | null = null
  doc.descendants((node, pos) => {
    if (range || node.isTextblock) return false
    if (node.type.name !== 'blockContainer' || node.attrs['id'] !== blockId) return true
    const content = node.firstChild
    if (!content?.isTextblock) return false
    const start = pos + 2
    let at = -1
    const blockText = textWithObjects(content)
    for (let n = 0; n <= occurrence; n++) {
      at = blockText.indexOf(text, at + 1)
      if (at === -1) return false
    }
    range = { from: start + at, to: start + at + text.length }
    return false
  })
  return range
}

/** The text of a block with one character per position, so that offsets in it are positions in the document. */
function textWithObjects(block: PMNode): string {
  let text = ''
  block.forEach((child) => {
    text += child.isText ? (child.text ?? '') : OBJECT_CHAR.repeat(child.nodeSize)
  })
  return text
}

/** The id of the top-level or nested block that contains a document position. */
export function blockIdAt(doc: PMNode, pos: number): string | null {
  const $pos = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)))
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth)
    if (node.type.name === 'blockContainer') return (node.attrs['id'] as string) ?? null
  }
  return null
}
