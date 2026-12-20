import { type BlockTypeSelectItem, blockTypeSelectItems } from '@blocknote/react'
import type { TFunction } from 'i18next'
import { Code2, Lightbulb } from 'lucide-react'
import type { BrowserEditor } from '../schema.ts'

/**
 * Block types a block can be turned into: BlockNote's text types plus our callout and the code block. Types with
 * special content (diagrams, files, columns) are created from the slash menu instead, because turning text into them
 * would lose formatting.
 */
export function turnIntoItems(editor: BrowserEditor, t: TFunction): BlockTypeSelectItem[] {
  const own: BlockTypeSelectItem[] = [
    { name: t('editor.menus.types.callout'), type: 'callout', icon: Lightbulb },
    { name: t('editor.menus.types.codeBlock'), type: 'codeBlock', icon: Code2 },
  ]
  return [...blockTypeSelectItems(editor), ...own.filter((item) => item.type in editor.schema.blockSchema)]
}

/** Whether a block is shown as this item: same type and the same values of the props the item sets. */
export function isItemOf(item: BlockTypeSelectItem, block: { type: string; props: Record<string, unknown> }): boolean {
  if (item.type !== block.type) return false
  return Object.entries(item.props ?? {}).every(([key, value]) => block.props[key] === value)
}
