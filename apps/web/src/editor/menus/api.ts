import type { MoveBlocksToPage } from '@twigpage/schema/api'
import type { z } from 'zod'
import { requestVoid } from '../../api/client.ts'

/** Routes the menus call that the shared API client does not list. */
export const menusApi = {
  moveBlocks: (pageId: string, body: z.input<typeof MoveBlocksToPage>) =>
    requestVoid('POST', `/pages/${encodeURIComponent(pageId)}/move-blocks`, { body }),
}
