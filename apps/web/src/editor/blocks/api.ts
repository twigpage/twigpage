import { Id } from '@twigpage/schema/api'
import { z } from 'zod'
import { api, request } from '../../api/client.ts'

/** HTTP calls of the blocks. Uploads are in `files/upload.ts`, because they need progress. */

export interface DatabaseChoice {
  id: string
  title: string
  icon: string | null
}

/** Databases whose title matches, among the pages the person may see. */
export async function searchDatabases(q: string, signal?: AbortSignal): Promise<DatabaseChoice[]> {
  if (!q.trim()) return []
  const result = await api.search({ q, titlesOnly: true, limit: 20 }, signal)
  return result.hits
    .filter((hit) => hit.page.kind === 'database')
    .map((hit) => ({ id: hit.page.id, title: hit.page.title, icon: hit.page.icon }))
}

/** Only what the block needs from the answer; the full database type belongs to the database views. */
const CreatedDatabase = z.object({ id: Id, views: z.array(z.object({ id: Id })) })

/** A new database below the page, so it shows up in the tree there as well. */
export async function createDatabase(input: { spaceId: string; parentId: string; title: string }) {
  return request('POST', '/databases', CreatedDatabase, { body: { ...input, icon: null, properties: [] } })
}
