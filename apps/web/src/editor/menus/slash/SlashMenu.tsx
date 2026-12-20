import { SuggestionMenuController } from '@blocknote/react'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useEditorEnv } from '../../context.tsx'
import { filterItems, groupItems, slashItems } from './items.tsx'

export function SlashMenu() {
  const { editor } = useEditorEnv()
  const { t } = useTranslation()
  const getItems = useCallback(
    // Ranking mixes groups; the menu labels each run of a group, so put each group back together (best group first).
    async (query: string) => groupItems(filterItems(slashItems(editor, t), query)),
    [editor, t],
  )
  return <SuggestionMenuController triggerCharacter="/" getItems={getItems} />
}
