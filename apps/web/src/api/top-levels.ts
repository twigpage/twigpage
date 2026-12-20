import type { TreeNode } from '@twigpage/schema/api'
import { api } from './client.ts'
import { ApiError } from './errors.ts'

/** As many spaces as the server accepts in one request. */
const MAX_SPACES = 100

interface Waiting {
  resolve(pages: TreeNode[]): void
  reject(error: unknown): void
}

let waiting = new Map<string, Waiting[]>()

/**
 * The top level of one space. Every space has its own query, so that changes and live updates concern only that space,
 * but the sidebar asks for all of them in the same moment: at the start and after a change of permissions. Those
 * questions go out as one request. With one request for each, 70 spaces kept the browser's few connections busy for
 * seconds, and the rows moved with every answer.
 */
export function loadTopLevel(spaceId: string): Promise<TreeNode[]> {
  return new Promise((resolve, reject) => {
    if (waiting.size === 0) setTimeout(send, 0)
    waiting.set(spaceId, [...(waiting.get(spaceId) ?? []), { resolve, reject }])
  })
}

function send() {
  const all = [...waiting]
  waiting = new Map()
  for (let start = 0; start < all.length; start += MAX_SPACES) void load(all.slice(start, start + MAX_SPACES))
}

async function load(wanted: [string, Waiting[]][]) {
  try {
    const levels = await api.topLevels(wanted.map(([spaceId]) => spaceId))
    const pages = new Map(levels.map((level) => [level.spaceId, level.pages]))
    for (const [spaceId, callers] of wanted) {
      const found = pages.get(spaceId)
      for (const { resolve, reject } of callers)
        if (found) resolve(found)
        else reject(new ApiError('not_found', 'Space not found.', 404))
    }
  } catch (error) {
    for (const { reject } of wanted.flatMap(([, callers]) => callers)) reject(error)
  }
}
