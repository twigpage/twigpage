import type { TwigpageBlock } from '@twigpage/schema/editor'
import { sql } from 'kysely'
import type { AppContext } from '../../src/core/context.ts'
import type { Tx } from '../../src/core/transaction.ts'
import type { Services } from '../../src/modules.ts'

/**
 * Small stand-ins for services other modules build, for the tests of the page tree only. Content is kept as plain text:
 * `docs.create` with markdown stores the text as the search text, and every `[[<page id>]]` becomes a link.
 */
export interface Fakes {
  services: Partial<Services>
  /** Calls in order, for assertions. */
  calls: string[]
  disconnected: string[]
  notified: { kind: string; userIds: readonly string[]; pageId: string | null; dedupeKey?: string }[]
  text(pageId: string): string | undefined
}

const LINK = /\[\[([0-9a-f-]{36})\]\]/g

export function fakeServices(): Fakes {
  const texts = new Map<string, string>()
  const calls: string[] = []
  const disconnected: string[] = []
  const notified: Fakes['notified'] = []

  async function store(tx: Tx, pageId: string, text: string): Promise<void> {
    texts.set(pageId, text)
    await sql`insert into page_docs (page_id, ydoc, schema_version, search_text, search_vector)
      select ${pageId}::uuid, ''::bytea, 1, ${text},
        to_tsvector(s.language, ${text}) from pages p join spaces s on s.id = p.space_id where p.id = ${pageId}::uuid
      on conflict (page_id) do update set search_text = excluded.search_text, search_vector = excluded.search_vector`.execute(
      tx.db,
    )
    await tx.db.deleteFrom('page_links').where('from_page', '=', pageId).execute()
    const targets = [...text.matchAll(LINK)].map((m) => m[1]!)
    if (targets.length > 0)
      await tx.db
        .insertInto('page_links')
        .values(
          targets.map((to, i) => ({ from_page: pageId, to_page: to, from_block: `b${i}`, kind: 'link' as const })),
        )
        .execute()
  }

  const docs: Partial<AppContext['docs']> = {
    async create(tx, pageId, content) {
      calls.push(`docs.create ${pageId}`)
      await store(tx, pageId, content.markdown ?? '')
    },
    async prepare(contents) {
      const textOf = (block: unknown) => (block as { content: string }).content
      return contents.map((content) => ({
        state: new Uint8Array(),
        derived: { text: content.markdown ?? content.blocks?.map(textOf).join('') ?? '', links: [] },
      }))
    },
    async createPrepared(tx, prepared) {
      for (const { pageId, doc } of prepared) {
        calls.push(`docs.createPrepared ${pageId}`)
        await store(tx, pageId, doc.derived?.text ?? '')
      }
    },
    /** The text stands in for a block, so that references in it are adapted as in a real document. */
    async blocks(pageId) {
      const text = texts.get(pageId)
      if (!text) return []
      return [{ id: 'x', type: 'paragraph', props: {}, content: text, children: [] } as unknown as TwigpageBlock]
    },
    async disconnect(pageIds) {
      disconnected.push(...pageIds)
    },
    async flush() {},
  }

  const databases: Partial<AppContext['databases']> = {
    async properties() {
      return []
    },
    async create(_tx, pageId) {
      calls.push(`databases.create ${pageId}`)
    },
    async initRow(tx, databaseId, pageId) {
      calls.push(`databases.initRow ${databaseId} ${pageId}`)
      await sql`update pages set row_number = coalesce((select max(row_number) from pages where database_id = ${databaseId}::uuid), 0) + 1
        where id = ${pageId}::uuid`.execute(tx.db)
    },
    async newRows(tx, databaseId, count) {
      calls.push(`databases.newRows ${databaseId} ${count}`)
      const { rows } = await sql<{ last: number }>`select coalesce(max(row_number), 0)::int as last from pages
        where database_id = ${databaseId}::uuid`.execute(tx.db)
      return { numbers: Array.from({ length: count }, (_, i) => rows[0]!.last + 1 + i), defaults: {} }
    },
    async changeProperties(tx, pageId, change) {
      calls.push(`databases.changeProperties ${pageId}`)
      await sql`update pages set properties = properties || ${JSON.stringify(change.set ?? {})}::jsonb
        where id = ${pageId}::uuid`.execute(tx.db)
    },
    async copySchema(_tx, from, to) {
      calls.push(`databases.copySchema ${from} ${to}`)
    },
    // Without schemas (see `create`) there is nothing to link.
    async keepSchemas() {},
    async linkCopies() {},
  }

  const notifications: AppContext['notifications'] = {
    async rememberMentions() {},
    async rememberMentionsOf() {},
    async announceMentions() {},
    async notify(_tx, input) {
      notified.push({
        kind: input.kind,
        userIds: input.userIds,
        pageId: input.pageId,
        ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
      })
    },
  }

  return {
    services: {
      docs: docs as AppContext['docs'],
      databases: databases as AppContext['databases'],
      notifications,
    },
    calls,
    disconnected,
    notified,
    text: (pageId) => texts.get(pageId),
  }
}
