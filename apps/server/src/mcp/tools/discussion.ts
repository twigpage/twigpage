import type { CommentThread, ContentBlock, PageContent, PageVersion, PickerUser } from '@twigpage/schema/api'
import type { TwigpageBlock } from '@twigpage/schema/editor'
import { z } from 'zod'
import { type Session, ToolError } from '../api.ts'
import { blockText, findBlock, hasText, isTable, notTakenOver, readBlocks, shorten } from '../blocks.ts'
import { anyId, pageId, type Tool, tool } from '../define.ts'
import { ContentInput, contentPart } from './pages.ts'

const body = z
  .string()
  .trim()
  .min(1)
  .max(20_000)
  .describe('Markdown: bold, italic, code, links, lists. Mention people as @[Name](user:<id>).')
const threadId = anyId('The thread').describe('Thread id from list_comments.')

const author = (a: CommentThread['comments'][number]['author']) =>
  `${a.user?.name ?? 'Unknown'}${a.agent ? ' (agent)' : ''}`

function threadText(thread: CommentThread, maxChars = Number.POSITIVE_INFINITY): string {
  const where = thread.blockId
    ? `on block ${thread.blockId}${thread.quote ? ` "${shorten(thread.quote, 200)}"` : ''}`
    : 'on the page'
  const state = thread.resolvedAt ? ` [resolved${thread.resolvedBy ? ` by ${thread.resolvedBy.name}` : ''}]` : ''
  const comments = thread.comments.map(
    (c) =>
      `  - ${author(c.author)}, ${c.createdAt}: ${c.body === null ? '(deleted)' : shorten(c.body, maxChars).replace(/\n/g, '\n    ')}`,
  )
  return [`Thread ${thread.id} ${where}${state}`, ...comments].join('\n')
}

/** What became of the place of a thread since it was started, or null if it is as it was. */
function changedPlace(thread: CommentThread, blocks: readonly TwigpageBlock[]): string | null {
  if (!thread.blockId) return null
  const block = findBlock(blocks, thread.blockId)
  if (!block) return '  The block is no longer on the page.'
  if (!thread.quote || hasText(block, thread.quote)) return null
  return `  The quoted text has changed since. The block now says: "${shorten(blockText(block), 500)}"`
}

export const listComments = tool({
  name: 'list_comments',
  title: 'List comments of a page',
  description:
    'Lists the comment threads of a page with all replies, and says where the commented text has changed or is gone. Resolved threads only with includeResolved.',
  readOnly: true,
  input: z.strictObject({ pageId: pageId(), includeResolved: z.boolean().default(false) }),
  async run(session, input) {
    const threads = await session.call<CommentThread[]>('GET', `/pages/${input.pageId}/threads`, {
      query: input.includeResolved ? {} : { resolved: false },
    })
    if (threads.length === 0)
      return input.includeResolved ? 'The page has no comments.' : 'The page has no open comments.'
    const blocks = threads.some((thread) => thread.blockId) ? await readBlocks(session, input.pageId) : []
    return threads
      .map((thread) => {
        const [head, ...comments] = threadText(thread).split('\n')
        return [head, changedPlace(thread, blocks), ...comments].filter((line) => line !== null).join('\n')
      })
      .join('\n\n')
  },
})

const isMissingPassage = (error: unknown) =>
  error instanceof ToolError && (error.details as { reason?: string } | undefined)?.reason === 'passage'

export const addComment = tool({
  name: 'add_comment',
  title: 'Comment on a page',
  description:
    'Starts a comment thread on a page, on one block, or on a passage of text inside a block (quote, which must occur in that block). Mentioned people are notified.',
  readOnly: false,
  input: z.strictObject({
    pageId: pageId(),
    body,
    blockId: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe('Block id from get_page (annotated). Omit for the whole page.'),
    quote: z
      .string()
      .min(1)
      .max(5000)
      .optional()
      .describe(
        'Exact text inside the block, without Markdown signs. Cells of a table cannot be marked: the comment belongs to the whole table then, so name the cell in the body.',
      ),
    occurrence: z.number().int().min(0).default(0).describe('Which occurrence of quote, from 0.'),
  }),
  async run(session, input) {
    const { blockId, quote, occurrence } = input
    if (quote && !blockId)
      throw new ToolError(
        'invalid_input',
        'A quote needs the blockId of the block that contains it. No comment was made.',
      )
    const block = blockId ? findBlock(await readBlocks(session, input.pageId), blockId) : null
    if (blockId && !block)
      throw new ToolError(
        'invalid_input',
        `The page has no block ${blockId} (any more). get_page shows the present ids. No comment was made.`,
      )
    const inTable = block !== null && isTable(block) && quote !== undefined && hasText(block, quote)
    const thread = await session
      .call<CommentThread>('POST', `/pages/${input.pageId}/threads`, {
        body: {
          blockId: blockId ?? null,
          passage: quote && !inTable ? { text: quote, occurrence, required: true } : null,
          body: input.body,
        },
      })
      .catch((error) => {
        if (!block || !isMissingPassage(error)) throw error
        throw new ToolError(
          'invalid_input',
          `The quote is not in the block${occurrence ? ` ${occurrence + 1} times` : ''}, so no comment was made. Quote plain text without Markdown signs, not across a mention, the edge of a link or a line break. The text of the block is now:\n${shorten(blockText(block), 4000) || '(no text)'}`,
        )
      })
    const where = thread.quote
      ? `the quoted text in block ${blockId}`
      : blockId
        ? `the whole block ${blockId}`
        : 'the page'
    const note = inTable ? ' It is a table, in which a quote cannot be marked: people see no passage.' : ''
    return [`Started thread ${thread.id} on ${where}.${note}`, ...(await notTakenOver(session, [], [input.body]))].join(
      '\n',
    )
  },
})

/** Enough to see what a comment is about. list_comments has all of it. */
const SHORT_COMMENT = 300

export const replyComment = tool({
  name: 'reply_comment',
  title: 'Reply to a comment thread',
  description: 'Adds a reply to an existing comment thread. Returns the thread, with what others wrote meanwhile.',
  readOnly: false,
  input: z.strictObject({ threadId, body }),
  async run(session, input) {
    const comment = await session.call<{ id: string }>('POST', `/threads/${input.threadId}/comments`, {
      body: { body: input.body },
    })
    const thread = await session.call<CommentThread>('GET', `/threads/${input.threadId}`)
    return [
      `Replied (comment ${comment.id}). The thread now:\n${threadText(thread, SHORT_COMMENT)}`,
      ...(await notTakenOver(session, [], [input.body])),
    ].join('\n')
  },
})

export const resolveComment = tool({
  name: 'resolve_comment',
  title: 'Resolve or reopen a thread',
  description: 'Marks a comment thread as resolved, or opens it again with resolved: false.',
  readOnly: false,
  idempotent: true,
  input: z.strictObject({ threadId, resolved: z.boolean().default(true) }),
  async run(session, input) {
    const thread = await session.call<CommentThread>(
      'POST',
      `/threads/${input.threadId}/${input.resolved ? 'resolve' : 'reopen'}`,
    )
    return `Thread ${thread.id} is ${thread.resolvedAt ? 'resolved' : 'open'}.`
  },
})

const KINDS: Record<PageVersion['kind'], string> = {
  auto: 'saved automatically while people or agents edited',
  named: 'saved by a person on purpose',
  before_restore: 'kept before an older version was restored',
  before_import: 'kept before an import replaced the content',
  before_agent: "kept before an agent's edit",
}

/** Agents took a page without versions for one without history. */
function whenSaved({ VERSION_IDLE_MINUTES: idle, VERSION_INTERVAL_MINUTES: interval }: Session['ctx']['config']) {
  const times = [
    ...(idle ? [`${idle} minutes after the last change`] : []),
    ...(interval ? [`every ${interval} minutes while editing goes on`] : []),
    'before an agent replaces or removes what people wrote',
  ]
  return `Versions are saved ${times.join(', ')}.`
}

export const listVersions = tool({
  name: 'list_versions',
  title: 'List versions of a page',
  description:
    'Lists saved versions of a page, newest first, with who changed something since the version before. Versions are saved after pauses in editing and at intervals, so the latest changes may not be in one yet.',
  readOnly: true,
  input: z.strictObject({
    pageId: pageId(),
    limit: z.number().int().min(1).max(100).default(20),
    cursor: z.string().max(200).optional(),
  }),
  async run(session, input) {
    const result = await session.call<{ items: PageVersion[]; nextCursor: string | null }>(
      'GET',
      `/pages/${input.pageId}/versions`,
      {
        query: { limit: input.limit, cursor: input.cursor },
      },
    )
    if (result.items.length === 0)
      return `The page has no saved versions yet. ${whenSaved(session.ctx.config)} The current content is in get_page.`
    const lines = result.items.map((v) => {
      const who = v.authors.map((a) => `${a.user?.name ?? 'Unknown'}${a.agent ? ' (agent)' : ''}`)
      return `- ${v.id} ${v.createdAt} ${v.kind}${v.name ? ` "${v.name}"` : ''} — title "${v.title}"${who.length ? `, by ${[...new Set(who)].join(', ')}` : ''}`
    })
    const more = result.nextCursor ? `\nOlder versions: call again with cursor "${result.nextCursor}".` : ''
    const kinds = [...new Set(result.items.map((v) => v.kind))].map((kind) => `${kind} = ${KINDS[kind]}`)
    return `${lines.join('\n')}${more}\nKinds: ${kinds.join('; ')}.`
  },
})

type Placed = ContentBlock & { under: string | null }
const flat = (blocks: readonly ContentBlock[], under: string | null = null): Placed[] =>
  blocks.flatMap((block) => [{ ...block, under }, ...flat(block.children, block.id)])

/** Blocks keep their ids, so each one can be compared with itself. */
async function compareVersions(session: Session, from: string, to: string, maxChars: number): Promise<string> {
  const read = (path: string) => session.call<PageContent>('GET', path, { query: { format: 'blocks' } })
  const old = await read(`/versions/${from}/content`)
  const next = await read(to === 'current' ? `/pages/${old.pageId}/content` : `/versions/${to}/content`)
  if (next.pageId !== old.pageId)
    throw new ToolError(
      'invalid_input',
      'The two versions belong to different pages. list_versions shows those of one.',
    )
  const [before, after] = [flat(old.blocks ?? []), flat(next.blocks ?? [])]
  const was = new Map(before.map((block) => [block.id, block]))
  const is = new Set(after.map((block) => block.id))
  const signed = (sign: string, block: ContentBlock) => block.markdown.trimEnd().replaceAll(/^/gm, `${sign} `)
  const changes = [
    ...(old.title === next.title ? [] : [`Title:\n- ${old.title}\n+ ${next.title}`]),
    ...after.flatMap((block) => {
      const past = was.get(block.id)
      if (!past) return [`Added block ${block.id}:\n${signed('+', block)}`]
      if (past.markdown !== block.markdown)
        return [`Changed block ${block.id}:\n${signed('-', past)}\n${signed('+', block)}`]
      return past.under === block.under ? [] : [`Moved block ${block.id} below ${block.under ?? 'the page itself'}`]
    }),
    ...before.filter((block) => !is.has(block.id)).map((block) => `Removed block ${block.id}:\n${signed('-', block)}`),
  ]
  const head = `From version ${from} to ${to === 'current' ? 'the current page' : `version ${to}`}`
  if (changes.length === 0) return `${head}: no block was added, changed or removed. Their order may differ.`
  const text = changes.join('\n\n')
  const cut = text.length > maxChars ? '\n[More changes follow: raise maxChars to see them.]' : ''
  return `${head}, ${changes.length} change${changes.length === 1 ? '' : 's'}:\n\n${shorten(text, maxChars)}${cut}`
}

export const getVersion = tool({
  name: 'get_version',
  title: 'Read an old version',
  description:
    'Reads the content of a saved version of a page as Markdown. Long versions come in parts like get_page. With compareTo it shows only the blocks that differ.',
  readOnly: true,
  input: z.strictObject({
    versionId: anyId('The version').describe('Version id from list_versions.'),
    compareTo: z
      .union([z.literal('current'), anyId('The version')])
      .optional()
      .describe(
        'Another version id, or "current" for the page as it is now. Shows what changed from this version to that.',
      ),
    ...ContentInput,
  }),
  async run(session, input) {
    if (input.compareTo) return compareVersions(session, input.versionId, input.compareTo, input.maxChars)
    const content = await session.call<PageContent>('GET', `/versions/${input.versionId}/content`, {
      query: { format: 'annotated' },
    })
    const head = input.cursor
      ? ''
      : `# ${content.title || 'Untitled'} (version ${input.versionId} of page ${content.pageId})\n\n`
    return `${head}${contentPart(content.markdown ?? '', input, 'get_version')}`
  },
})

export const listUsers = tool({
  name: 'list_users',
  title: 'Find people',
  description: 'Finds people by name, for mentions (@[Name](user:<id>)) and person properties.',
  readOnly: true,
  input: z.strictObject({
    query: z.string().trim().max(200).optional().describe('Part of the name. Omit to list people.'),
  }),
  async run(session, input) {
    const users = await session.call<PickerUser[]>('GET', '/users', { query: { query: input.query } })
    if (users.length === 0) return input.query ? `Nobody matches "${input.query}".` : 'No people found.'
    return users.map((u) => `- ${u.name} (${u.id})${u.kind === 'service' ? ' [service account]' : ''}`).join('\n')
  },
})

export const DISCUSSION_TOOLS: Tool[] = [
  listComments,
  addComment,
  replyComment,
  resolveComment,
  listVersions,
  getVersion,
  listUsers,
]
