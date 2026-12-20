import type {
  ChangeProperties,
  Database,
  Outline,
  Page,
  PageContent,
  PickerUser,
  QueryResult,
  SearchResult,
  Space,
  TreeNode,
} from '@twigpage/schema/api'
import { MAX_MARKDOWN_CHARS, pageSegment } from '@twigpage/schema/api'
import { z } from 'zod'
import { type Session, ToolError } from '../api.ts'
import { notTakenOver } from '../blocks.ts'
import { anyId, pageId, type Tool, tool } from '../define.ts'
import { fitting, noRefs, pageLine, part, path, propertyLines, type Refs, readable } from '../format.ts'
import { toChange, visibleDatabase } from '../names.ts'

/** The address people open. It carries the title, so it reads well where an agent passes it on; the id alone decides. */
const url = (session: Session, page: { id: string; title: string }) =>
  `${session.ctx.config.PUBLIC_URL}/p/${pageSegment(page.id, page.title)}`
const titleOf = (page: { title: string }) => page.title.trim() || 'Untitled'

/** Space and pages above, as far as the caller may see them. */
async function placeOf(session: Session, page: Page): Promise<string> {
  const spaces = await session.call<Space[]>('GET', '/spaces')
  return [spaces.find((space) => space.id === page.spaceId)?.name ?? 'Space', ...page.breadcrumbs.map(titleOf)].join(
    ' / ',
  )
}

/** The same as a part of a sentence. */
async function placeWords(session: Session, page: Page): Promise<string> {
  const place = await placeOf(session, page)
  const above = page.breadcrumbs.at(-1)
  return above ? `below ${titleOf(above)} (path: ${place})` : `at the top level of ${place}`
}

/** How a page stands in a database after a change of its place. */
async function rowState(session: Session, before: Page, after: Page): Promise<string> {
  if (after.databaseId && after.databaseId !== before.databaseId) {
    const database = await session.call<Database>('GET', `/databases/${after.databaseId}`)
    const states = database.properties
      .filter((property) => property.type === 'status')
      .map((property) => `${property.name}: ${readable(property, after.properties[property.id], noRefs())}`)
    return ` It is now a row of the database ${pageLine(database)}${states.length ? ` with ${states.join(', ')}` : ''}.`
  }
  if (before.databaseId && !after.databaseId)
    return ' It is no longer a row of a database: its property values are hidden, but kept in case it returns there.'
  return ''
}

export const search = tool({
  name: 'search',
  title: 'Search pages',
  description:
    'Full-text search over titles and text of all pages you can see. Returns pages with their path and a snippet where `<<…>>` marks the matches. Pages with all words come first; if there are few, pages with similar spelling or only some of the words follow, marked "not all words found" with the missing words. Narrow it with spaceId or underPageId; titlesOnly finds pages by name.',
  readOnly: true,
  input: z.strictObject({
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe('Words to find, or a code or version as it is written (A5-022). "Quotes" find an exact phrase.'),
    spaceId: anyId('The space').optional().describe('Only this space.'),
    underPageId: pageId('Only this page and everything below it.').optional(),
    titlesOnly: z.boolean().default(false).describe('Match titles only.'),
    limit: z.number().int().min(1).max(50).default(10),
    offset: z
      .number()
      .int()
      .min(0)
      .max(1000)
      .default(0)
      .describe('Skip this many results, for the next page of results.'),
  }),
  async run(session, input) {
    const result = await session.call<SearchResult>('GET', '/search', {
      query: {
        q: input.query,
        spaceId: input.spaceId,
        under: input.underPageId,
        titlesOnly: input.titlesOnly,
        limit: input.limit,
        offset: input.offset,
      },
    })
    if (result.hits.length === 0) return `No pages match "${input.query}".`
    const lines = result.hits.map((hit, i) => {
      const where = hit.breadcrumbs.length ? ` — in ${path(hit.breadcrumbs)}` : ''
      const first = hit.match !== 'complete' && (i === 0 || result.hits[i - 1]!.match === 'complete')
      const none = i === 0 && input.offset === 0 ? 'No page has all these words as written. ' : ''
      const head = first ? `${none}With similar words, or only some of them:\n` : ''
      const kind = hit.page.kind === 'database' ? ' [database]' : hit.page.databaseId ? ' [database row]' : ''
      const missing = hit.missing?.length ? ` [not all words found, missing: ${hit.missing.join(', ')}]` : ''
      return `${head}- ${pageLine(hit.page)}${kind}${where}${missing}\n  ${hit.snippet.replace(/\s+/g, ' ').trim()}`
    })
    const more =
      result.total > input.offset + result.hits.length
        ? `\nMore results: offset ${input.offset + result.hits.length}.`
        : ''
    return `${result.total} result${result.total === 1 ? '' : 's'}:\n${lines.join('\n')}${more}`
  },
})

const MAX_NODES = 300
/** Databases in one list whose rows are counted: each one is a query. */
const MAX_COUNTED = 50

const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`

/** Rows the caller may see. */
const rowCount = async (session: Session, databaseId: string): Promise<number> =>
  (await session.call<QueryResult>('POST', `/databases/${databaseId}/query`, { body: { limit: 1 } })).total

export const listPages = tool({
  name: 'list_pages',
  title: 'List pages as a tree',
  description:
    'Shows the page tree. Without arguments: the spaces you can see. With spaceId: the top level of that space. With pageId: the pages below that page. depth > 1 shows deeper levels too. Databases show how many rows they have; query_database lists the rows.',
  readOnly: true,
  input: z.strictObject({
    spaceId: anyId('The space').optional(),
    pageId: pageId('List the pages below this page.').optional(),
    depth: z.number().int().min(1).max(4).default(1).describe('Levels to show, 1 to 4.'),
  }),
  async run(session, input) {
    if (!input.spaceId && !input.pageId) {
      const spaces = await session.call<Space[]>('GET', '/spaces')
      if (spaces.length === 0) return 'You cannot see any space.'
      return `Spaces:\n${spaces.map((s) => `- ${s.icon ? `${s.icon} ` : ''}${s.name} (space ${s.id})${s.description ? ` — ${s.description}` : ''}`).join('\n')}\nCall list_pages with a spaceId to see its pages.`
    }
    const top = input.pageId ? await session.call<Page>('GET', `/pages/${input.pageId}`) : null
    if (top?.kind === 'database')
      return `${pageLine(top)} is a database with ${counted(await rowCount(session, top.id), 'row')}. query_database reads them, get_database shows the properties.`
    const spaceId = top?.spaceId ?? input.spaceId
    const lines: string[] = []
    let count = 0
    let databases = 0
    const rows = async (id: string) =>
      ++databases > MAX_COUNTED ? '' : `, ${counted(await rowCount(session, id), 'row')}`
    const walk = async (parentId: string | undefined, level: number): Promise<void> => {
      const nodes = await session.call<TreeNode[]>('GET', `/spaces/${spaceId}/tree`, { query: { parentId } })
      for (const node of nodes) {
        if (count >= MAX_NODES) return
        count++
        const kind = node.kind === 'database' ? ` [database${await rows(node.id)}]` : ''
        const more = node.hasChildren && level >= input.depth ? ' [has pages below]' : ''
        lines.push(`${'  '.repeat(level - 1)}- ${pageLine(node)}${kind}${more}`)
        if (node.hasChildren && level < input.depth) await walk(node.id, level + 1)
      }
    }
    await walk(input.pageId, 1)
    if (lines.length === 0) return input.pageId ? 'There are no pages below this page.' : 'The space has no pages yet.'
    const cut =
      count >= MAX_NODES ? `\nOnly the first ${MAX_NODES} pages are shown; list a single page with less depth.` : ''
    return `${lines.join('\n')}${cut}`
  },
})

/** Names for the ids in a row's values: people through the API, pages one by one (they need a permission check). */
async function refsFor(session: Session, database: Database, values: Record<string, unknown>): Promise<Refs> {
  const refs = noRefs()
  const ids = (types: string[]) =>
    database.properties
      .filter((p) => types.includes(p.type))
      .flatMap((p) => {
        const value = values[p.id]
        return Array.isArray(value) ? value.map(String) : typeof value === 'string' ? [value] : []
      })
  const users = [...new Set(ids(['person', 'created_by', 'edited_by']))]
  if (users.length)
    for (const user of await session.call<PickerUser[]>('GET', '/users', { query: { ids: users.join(',') } }))
      refs.users[user.id] = { name: user.name }
  for (const id of [...new Set(ids(['relation']))].slice(0, 50)) {
    const page = await session.call<Page>('GET', `/pages/${id}`).catch(() => null)
    if (page) refs.pages[id] = { title: page.title }
  }
  const files = [...new Set(ids(['files']))]
  if (files.length) for (const [id, info] of await session.ctx.files.info(files)) refs.files[id] = { name: info.name }
  return refs
}

const FORMATS =
  'annotated (default) adds `<!-- block <id> <checksum> -->` before every block, which edit_page needs; markdown is plain'

export const ContentInput = {
  format: z.enum(['annotated', 'markdown']).default('annotated').describe(`${FORMATS}.`),
  cursor: z.string().max(200).optional().describe('From the previous answer, to read the next part of a long page.'),
  maxChars: z.number().int().min(2000).max(200_000).default(40_000).describe('Size of one part.'),
}

export function contentPart(
  content: string,
  input: { format: 'annotated' | 'markdown'; cursor?: string | undefined; maxChars: number },
  nextCall: string,
): string {
  const piece = part(content, input.cursor ?? null, input.maxChars, input.format === 'annotated')
  if (piece.total === 0 || !piece.text.trim()) return 'Content: (empty)'
  const whole = piece.first === 0 && piece.nextCursor === null
  const header = whole ? 'Content:' : `Content, blocks ${piece.first + 1}–${piece.last + 1} of ${piece.total}:`
  const footer = piece.nextCursor
    ? `\n\n[More content follows: call ${nextCall} with cursor "${piece.nextCursor}".]`
    : ''
  return `${header}\n${piece.text}${footer}`
}

/** Longest text of a heading in the list. The rest of it does not help to choose. */
const MAX_HEADING_CHARS = 200

/** The headings of a page or section, one per line, as `section` takes them. */
function outlinePart(outline: Outline, input: { cursor?: string | undefined; maxChars: number }): string {
  const { chars, headings } = outline
  const size = `about ${chars.toLocaleString('en')} characters`
  if (headings.length === 0)
    return chars === 0 ? 'Content: (empty)' : `There are no headings. Everything together has ${size}.`
  const lines = headings.map(({ id, level, text, chars }) => {
    const title = text.length > MAX_HEADING_CHARS ? `${text.slice(0, MAX_HEADING_CHARS)}…` : text || '(empty)'
    return `${'#'.repeat(level)} ${title} (${id}, ${chars.toLocaleString('en')})`
  })
  // Sizes may change between two parts: somebody types. The headings and their order may not.
  const identity = headings.map(({ id, level, text }) => `${id} ${level} ${text}`)
  const { start, end, nextCursor } = fitting(lines, identity, input.cursor ?? null, input.maxChars)
  const which =
    nextCursor || start > 0 ? `Headings ${start + 1}–${end} of ${lines.length}` : `Headings (${lines.length})`
  const footer = nextCursor
    ? `[More headings follow: call get_page with the same input and cursor "${nextCursor}".]`
    : 'To read one section, call get_page with section = the id of its heading.'
  return `${which}, each with its id and the characters of its section. Everything together has ${size}.\n\n${lines.slice(start, end).join('\n')}\n\n${footer}`
}

export const getPage = tool({
  name: 'get_page',
  title: 'Read a page',
  description:
    'Reads a page: title, path, properties (for database rows) and content as Markdown. In the annotated format every block starts with `<!-- block <id> <checksum> -->`; use these ids and checksums with edit_page. For a long page, read its headings first (format "outline"), then only the section you need. Long pages come in parts: pass the returned cursor to get the next part. If the page changes between parts, you are told to start again.',
  readOnly: true,
  input: z.strictObject({
    pageId: pageId(),
    section: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe(
        'A heading\'s id, or its text if only one heading has it ("Goals"): reads only it and what follows up to the next heading of the same or a higher level.',
      ),
    ...ContentInput,
    format: z
      .enum(['annotated', 'markdown', 'outline'])
      .default('annotated')
      .describe(`${FORMATS}; outline lists only the headings, with their ids and the size of each section.`),
  }),
  async run(session, input) {
    const page = await session.call<Page>('GET', `/pages/${input.pageId}`)
    if (page.deletedAt)
      return `${pageLine(page)} is in the trash since ${page.deletedAt}. restore_page brings it back; then it can be read.`
    const content = await session.call<PageContent>('GET', `/pages/${input.pageId}/content`, {
      query: { format: input.format === 'outline' ? 'outline' : 'annotated', section: input.section },
    })
    const out: string[] = []
    if (!input.cursor) {
      out.push(`# ${page.icon ? `${page.icon} ` : ''}${titleOf(page)}`)
      out.push(`id: ${page.id} | address: ${url(session, page)}`)
      out.push(`path: ${await placeOf(session, page)} (space ${page.spaceId})`)
      out.push(
        `your role: ${page.role} | updated ${page.updatedAt}${page.updatedBy.user ? ` by ${page.updatedBy.user.name}${page.updatedBy.agent ? ' (agent)' : ''}` : ''}`,
      )
      if (page.kind === 'database')
        out.push('This page is a database: use get_database and query_database for its rows.')
      if (page.openThreads) out.push(`Open comment threads: ${page.openThreads} (list_comments).`)
      if (page.databaseId) {
        const database = await visibleDatabase(session, page.databaseId)
        if (database) {
          out.push(`Row of database "${titleOf(database)}" (${database.id}). Properties:`)
          out.push(...propertyLines(database, page.properties, await refsFor(session, database, page.properties)))
        } else out.push('Row of a database that you cannot see, so its properties are not shown.')
      }
      if (input.section) out.push(`Only the section of heading ${input.section}.`)
      out.push('')
    }
    if (input.format === 'outline') out.push(outlinePart(content.outline!, input))
    else {
      const next = input.section ? `get_page with section "${input.section}" and` : 'get_page'
      out.push(contentPart(content.markdown ?? '', { ...input, format: input.format }, next))
    }
    return out.join('\n')
  },
})

const NamedValues = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]))
  .describe(
    'Property values by property name. Select and status: the option name; multi-select: list of option names; person: names, user ids or "me"; relation: page ids or titles; date: "2030-01-31", with time "2030-01-31T09:00:00Z", range ["2030-01-31", "2030-02-02"], as get_database says for the property; checkbox: true/false.',
  )

export const createPage = tool({
  name: 'create_page',
  title: 'Create a page',
  description:
    'Creates a page with Markdown content below parentId, or at the top of a space with spaceId. If the parent is a database, the page becomes a row and properties can be given by name. Returns the new id.',
  readOnly: false,
  input: z.strictObject({
    title: z.string().max(2000),
    parentId: pageId('Parent page or database. Omit for the top level of a space.').optional(),
    spaceId: anyId('The space').optional().describe('Needed when there is no parentId.'),
    markdown: z
      .string()
      .max(MAX_MARKDOWN_CHARS)
      .optional()
      .describe(
        'Content in Markdown. Link to a page: [Title](page:<id>); mention: @[Name](user:<id>); box: a line ":::callout", the text, a line ":::"; foldable: ":::toggle[Label]" … ":::"; to-do: "- [ ] text".',
      ),
    icon: z.string().max(20).optional().describe('One emoji.'),
    properties: NamedValues.optional(),
  }),
  async run(session, input) {
    let spaceId = input.spaceId
    let databaseId: string | null = null
    if (input.parentId) {
      const parent = await session.call<Page>('GET', `/pages/${input.parentId}`)
      spaceId = parent.spaceId
      if (parent.kind === 'database') databaseId = parent.id
    }
    if (!spaceId)
      throw new ToolError(
        'invalid_input',
        'Give a parentId or a spaceId. list_pages without arguments shows the spaces.',
      )
    let properties: ChangeProperties | undefined
    if (input.properties && Object.keys(input.properties).length) {
      if (!databaseId)
        throw new ToolError(
          'invalid_input',
          'Properties only exist for rows of a database: use a database as parentId, or leave out properties. No page was created.',
        )
      const database = await session.call<Database>('GET', `/databases/${databaseId}`)
      properties = await toChange(session, database, { set: input.properties })
    }
    const page = await session.call<Page>('POST', '/pages', {
      body: {
        spaceId,
        parentId: input.parentId ?? null,
        title: input.title,
        icon: input.icon ?? null,
        ...(input.markdown !== undefined ? { markdown: input.markdown } : {}),
        ...(properties ? { properties } : {}),
      },
    })
    const created = `Created ${pageLine(page)}${databaseId ? ' as a database row' : ''}. Address: ${url(session, page)}`
    return [created, ...(await notTakenOver(session, input.markdown ? [input.markdown] : []))].join('\n')
  },
})

export const updatePage = tool({
  name: 'update_page',
  title: 'Change title or icon',
  description:
    'Changes title, icon or full width of a page. Content is changed with edit_page, properties with update_properties.',
  readOnly: false,
  idempotent: true,
  input: z.strictObject({
    pageId: pageId(),
    title: z.string().max(2000).optional(),
    icon: z.string().max(20).nullable().optional().describe('One emoji, or null to remove it.'),
    fullWidth: z.boolean().optional(),
  }),
  async run(session, input) {
    const { pageId: id, ...patch } = input
    if (Object.keys(patch).length === 0)
      throw new ToolError('invalid_input', 'Nothing to change: give title, icon or fullWidth.')
    const page = await session.call<Page>('PATCH', `/pages/${id}`, { body: patch })
    return `Updated ${pageLine(page)}.`
  },
})

export const movePage = tool({
  name: 'move_page',
  title: 'Move a page',
  description:
    'Moves a page with everything below it under another page, or to the top level of a space (parentId null and spaceId). Into a database it becomes a row, with the default status unless it had one there before; out of a database its property values are hidden. afterPageId places it after that sibling; otherwise it goes last.',
  readOnly: false,
  idempotent: true,
  input: z.strictObject({
    pageId: pageId('The page to move.'),
    parentId: pageId('The new parent. null: top level of spaceId.').nullable(),
    spaceId: anyId('The space').optional().describe('Needed when parentId is null.'),
    afterPageId: pageId('Place it directly after this sibling.').optional(),
  }),
  async run(session, input) {
    let spaceId = input.spaceId
    if (input.parentId) spaceId = (await session.call<Page>('GET', `/pages/${input.parentId}`)).spaceId
    if (!spaceId) throw new ToolError('invalid_input', 'Give the spaceId when moving to the top level (parentId null).')
    const before = await session.call<Page>('GET', `/pages/${input.pageId}`)
    const page = await session.call<Page>('POST', `/pages/${input.pageId}/move`, {
      body: { spaceId, parentId: input.parentId, ...(input.afterPageId ? { after: input.afterPageId } : {}) },
    })
    return `Moved ${pageLine(page)}. It is now ${await placeWords(session, page)}.${await rowState(session, before, page)}`
  },
})

export const deletePage = tool({
  name: 'delete_page',
  title: 'Move a page to the trash',
  description:
    'Moves a page and everything below it to the trash. People can restore it from there (also with restore_page). Nothing is deleted permanently.',
  readOnly: false,
  destructive: true,
  idempotent: true,
  input: z.strictObject({ pageId: pageId() }),
  async run(session, input) {
    const page = await session.call<Page>('GET', `/pages/${input.pageId}`)
    if (page.deletedAt) return `${pageLine(page)} is already in the trash.`
    await session.call('DELETE', `/pages/${input.pageId}`)
    return `Moved ${pageLine(page)} and everything below it to the trash. It was ${await placeWords(session, page)}; restore_page brings it back there.`
  },
})

export const restorePage = tool({
  name: 'restore_page',
  title: 'Restore a page from the trash',
  description:
    'Brings a page from the trash back to its old place, with the pages that went to the trash with it. If the page above it is still in the trash, it goes to the top level of the space; restore the upper page first to keep the old place.',
  readOnly: false,
  idempotent: true,
  input: z.strictObject({ pageId: pageId() }),
  async run(session, input) {
    const before = await session.call<Page>('GET', `/pages/${input.pageId}`)
    if (!before.deletedAt) return `${pageLine(before)} is not in the trash.`
    const page = await session.call<Page>('POST', `/pages/${input.pageId}/restore`)
    const above = before.breadcrumbs.at(-1)
    const moved =
      before.parentId && !page.parentId && above
        ? ` Reason: ${pageLine(above)}, where it was before, is still in the trash. Once that is restored, move_page can put this page back.`
        : ''
    return `Restored ${pageLine(page)}. It is now ${await placeWords(session, page)}.${moved}${await rowState(session, before, page)} Address: ${url(session, page)}`
  },
})

export const PAGE_TOOLS: Tool[] = [
  search,
  listPages,
  getPage,
  createPage,
  updatePage,
  movePage,
  deletePage,
  restorePage,
]
