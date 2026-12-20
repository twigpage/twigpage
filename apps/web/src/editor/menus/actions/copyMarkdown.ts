import { notifications } from '@mantine/notifications'
import { type QueryClient, useQueryClient } from '@tanstack/react-query'
import type { Page, UserRef } from '@twigpage/schema/api'
import type { TwigpageBlock } from '@twigpage/schema/editor'
import { blocksToMarkdown, type MarkdownNames } from '@twigpage/schema/markdown'
import { useTranslation } from 'react-i18next'
import { keys } from '../../../api/queries.ts'
import { copyText } from '../../../lib/clipboard.ts'
import { absolutePageUrl } from '../../../lib/page-url.ts'
import { useEditorEnv } from '../../context.tsx'
import { personKey } from '../../inline/mentions/UserMention.tsx'

/**
 * Names for mentions as far as this browser knows them. Pages the reader cannot see are not in the cache (the API
 * refused them), so their titles cannot leak into the copied text; the converter then writes the bare reference.
 */
export function namesFromCache(client: QueryClient): MarkdownNames {
  const origin = window.location.origin
  return {
    page: (pageId) => {
      const page = client.getQueryData<Page>(keys.page(pageId))
      return page ? { title: page.title, url: absolutePageUrl(pageId, page.title) } : undefined
    },
    user: (userId) => client.getQueryData<UserRef | null>(personKey(userId))?.name,
    file: (fileId) => ({ name: fileId, url: `${origin}/api/v1/files/${fileId}` }),
  }
}

/** The whole page as Markdown, with the same converter the server and the agents use. */
export function pageMarkdown(blocks: readonly TwigpageBlock[], client: QueryClient): string {
  return blocksToMarkdown(blocks, { names: namesFromCache(client) })
}

/** Puts the page as it is in this tab on the clipboard. Tells the person, and the caller, whether that worked. */
export function useCopyMarkdown(): () => Promise<boolean> {
  const { editor } = useEditorEnv()
  const { t } = useTranslation()
  const client = useQueryClient()
  return async () => {
    try {
      await copyText(pageMarkdown(editor.document as TwigpageBlock[], client))
      notifications.show({ message: t('editor.menus.actions.markdownCopied'), autoClose: 2000 })
      return true
    } catch (error) {
      console.error('Copying the page as Markdown failed', error)
      notifications.show({ color: 'red', message: t('editor.menus.actions.copyFailed') })
      return false
    }
  }
}
