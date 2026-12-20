import { sql } from 'kysely'
import { isUuid } from '../core/ids.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'

export interface ContentMention {
  blockId: string
  userId: string
  /** Text of the block, for the excerpt. */
  text: string
}

type Node = Record<string, unknown>
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Plain text of inline content (text, links, mentions, table cells), without the text of child blocks. */
function inlineText(value: unknown, names: ReadonlyMap<string, string>): string {
  if (Array.isArray(value)) return value.map((v) => inlineText(v, names)).join('')
  if (!isNode(value)) return ''
  if (value['type'] === 'userMention') {
    const id = (value['props'] as Node | undefined)?.['userId']
    return `@${(typeof id === 'string' && names.get(id)) || ''}`
  }
  if (typeof value['text'] === 'string') return value['text']
  if (value['type'] === 'tableContent') return inlineText(value['rows'], names)
  if (Array.isArray(value['cells'])) return value['cells'].map((c) => inlineText(c, names)).join(' ')
  return inlineText(value['content'], names)
}

/**
 * People mentioned in the blocks, with the block that holds each mention. Looks into every level of the tree. Clients
 * write the ids, so anything that is no id is left out; whether the person exists is for the caller to check.
 */
export function contentMentions(blocks: unknown, names: ReadonlyMap<string, string> = new Map()): ContentMention[] {
  const found = new Map<string, ContentMention>()
  const visit = (value: unknown, block: Node | null) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, block)
      return
    }
    if (!isNode(value)) return
    const isBlock = typeof value['id'] === 'string' && Array.isArray(value['children'])
    const current = isBlock ? value : block
    if (value['type'] === 'userMention' && current) {
      const id = (value['props'] as Node | undefined)?.['userId']
      if (isUuid(id)) {
        const userId = id.toLowerCase()
        const blockId = current['id'] as string
        const text = inlineText(current['content'], names).replace(/\s+/g, ' ').trim()
        found.set(`${blockId}:${userId}`, { blockId, userId, text })
      }
    }
    for (const [key, child] of Object.entries(value)) if (key !== 'props') visit(child, current)
  }
  visit(blocks, null)
  return [...found.values()]
}

/** Stores mentions as known and returns those that were not known before. Ids that belong to nobody are left out. */
export async function addKnownMentions(
  tx: Tx,
  pageId: string,
  mentions: readonly ContentMention[],
): Promise<{ block_id: string; user_id: string }[]> {
  return addMentionsOf(
    tx,
    mentions.map((mention) => ({ pageId, ...mention })),
  )
}

/** Like `addKnownMentions` for mentions on several pages. */
export async function addMentionsOf(
  tx: Tx,
  mentions: readonly { pageId: string; blockId: string; userId: string }[],
): Promise<{ block_id: string; user_id: string }[]> {
  if (mentions.length === 0) return []
  const { rows } = await sql<{ block_id: string; user_id: string }>`
    insert into known_mentions (page_id, block_id, user_id)
    select m.page_id, m.block_id, m.user_id
    from unnest(${mentions.map((m) => m.pageId)}::uuid[], ${mentions.map((m) => m.blockId)}::text[],
      ${mentions.map((m) => m.userId)}::uuid[]) as m(page_id, block_id, user_id)
    where exists (select 1 from users u where u.id = m.user_id)
    order by m.page_id, m.block_id, m.user_id
    on conflict do nothing returning block_id, user_id`.execute(tx.db)
  return rows
}

/** Like `contentMentions`, with the names of the people in the texts. */
export async function namedMentions(db: Db, blocks: unknown): Promise<ContentMention[]> {
  const ids = [...new Set(contentMentions(blocks).map((mention) => mention.userId))]
  if (ids.length === 0) return []
  const people = await db.selectFrom('users').select(['id', 'name']).where('id', 'in', ids).execute()
  return contentMentions(blocks, new Map(people.map((person) => [person.id, person.name])))
}

/** The first mention of each person. */
export function firstPerPerson(mentions: readonly ContentMention[]): ContentMention[] {
  const seen = new Set<string>()
  return mentions.filter(({ userId }) => !seen.has(userId) && seen.add(userId))
}
