import type {
  BlockOperation,
  ContentBlock,
  ContentFormat,
  EditResult,
  ErrorCode,
  Outline,
  StaleBlockDetails,
} from '@twigpage/schema/api'
import type { TwigpageBlock, TwigpagePartialBlock } from '@twigpage/schema/editor'
import {
  blocksToMarkdown,
  blocksToText,
  blockToMarkdown,
  type MarkdownNames,
  markdownToBlocks,
} from '@twigpage/schema/markdown'
import { linkMark } from '../core/link-marks.ts'
import {
  type EditAnswer,
  type EditedText,
  editAnswer,
  editedText,
  type Numbered,
  numberedBlock,
  numbers,
  restate,
  type Written,
  withNumber,
  writtenHash,
} from './answer.ts'
import { type Fitted, fit } from './rescue.ts'
import {
  appendUpdate,
  applyOperations,
  blocksToState,
  checksum,
  countBlocks,
  DocError,
  extractBlocks,
  findBlock,
  linkedPageIds,
  markCommentUpdate,
  outlineOf,
  type PageLink,
  pageLinks,
  type References,
  type Refusal,
  readableBlocks,
  references,
  repairUpdate,
  replaceAllUpdate,
  restoreUpdate,
  sectionBlocks,
  stateToBlocks,
  unmarkCommentUpdate,
  validateState,
  visibleText,
  withLines,
} from './ydoc.ts'

/**
 * The heavy work on documents. Runs in worker threads (see `pool.ts`), so every input and output is plain data.
 * Bump DERIVE_VERSION whenever `derive` produces something different; a job then derives all stored pages again.
 */
export const DERIVE_VERSION = 3

/** Names for ids in a document, looked up by the caller with the reader's permissions. */
export interface Names {
  pages: Record<string, { title: string; url: string }>
  users: Record<string, string>
  files: Record<string, { name: string; url: string }>
  databases: Record<string, { title: string; url: string }>
}

export type Task =
  /** `section`: only this heading and what belongs to it. */
  | { kind: 'blocks'; state: Uint8Array; section?: string | undefined }
  | { kind: 'render'; blocks: TwigpageBlock[]; format: ContentFormat; names: Names }
  | { kind: 'derive'; state: Uint8Array }
  | { kind: 'validate'; state: Uint8Array }
  | { kind: 'repair'; state: Uint8Array }
  | ({ kind: 'build' } & NewContent)
  /** Builds and derives many small documents in one run. */
  | { kind: 'create'; documents: NewContent[] }
  /** `open`: somebody has the page open for editing. */
  | { kind: 'edit'; state: Uint8Array; operations: BlockOperation[]; open: boolean }
  /** What the caller of an edit gets to see, once the names in it are known. */
  | { kind: 'answer'; answer: EditAnswer; names: Names }
  /** The answer of an edit for the state that was stored, see `restate`. */
  | { kind: 'restate'; state: Uint8Array; answer: EditAnswer }
  | { kind: 'refusal'; refusal: EditRefusal; names: Names }
  /** Whether the document has all these texts in the same blocks. */
  | { kind: 'holds'; state: Uint8Array; texts: Written[] }
  | { kind: 'replaceAll'; state: Uint8Array; blocks: TwigpagePartialBlock[] }
  | { kind: 'restore'; state: Uint8Array; version: Uint8Array }
  | { kind: 'extract'; state: Uint8Array; blockIds: string[] }
  | { kind: 'append'; state: Uint8Array; blocks: TwigpageBlock[] }
  /** The document with more lines of text at its end. */
  | { kind: 'withLines'; state: Uint8Array; lines: string[] }
  /** See `fit`. */
  | { kind: 'fit'; state: Uint8Array; update: Uint8Array }
  | {
      kind: 'mark'
      state: Uint8Array
      threadId: string
      blockId: string
      passage: { text: string; occurrence: number }
    }
  | { kind: 'unmark'; state: Uint8Array; threadId: string }
  /** What the Markdown reader cannot take over from `texts`, and the pages that links in them and in `inline` name. */
  | { kind: 'notes'; texts: string[]; inline: string[] }

export interface NewContent {
  blocks?: TwigpagePartialBlock[]
  markdown?: string
}

export interface Derived {
  text: string
  links: PageLink[]
}

/** An edit that was refused because a block is not as the caller expected. */
export interface EditRefusal {
  message: string
  reason: Refusal['reason']
  find?: string
  stale: { blockId: string; current: Numbered | null }[]
  /** See `Refusal`. */
  cell?: TwigpageBlock
}

/** What the rule for versions needs to know about a change. */
export interface ChangeSize {
  /** Blocks of the page before, counted with children. */
  totalBefore: number
  /** Blocks that were replaced or removed, counted with children. */
  removed: number
  text: EditedText
}

export type EditOutput =
  | ({ refusal: null; update: Uint8Array | null; answer: EditAnswer; refs: References } & ChangeSize)
  | { refusal: EditRefusal; refs: References }

export interface Results {
  blocks: { blocks: TwigpageBlock[]; refs: References }
  render: { markdown?: string; blocks?: ContentBlock[]; outline?: Outline }
  derive: Derived
  validate: null
  repair: Uint8Array | null
  build: Uint8Array
  /** `problem`: why a document could be built but not derived. */
  create: { state: Uint8Array; derived: Derived | null; problem?: string }[]
  edit: EditOutput
  answer: Pick<EditResult, 'blocks' | 'markdown'>
  restate: { answer: EditAnswer; refs: References }
  refusal: { message: string; details: StaleBlockDetails }
  holds: boolean
  replaceAll: Uint8Array | null
  restore: Uint8Array | null
  extract: { update: Uint8Array | null; blocks: TwigpageBlock[] } & ChangeSize
  append: Uint8Array | null
  withLines: Uint8Array
  fit: Fitted
  mark: { update: Uint8Array | null; text: string } | null
  unmark: Uint8Array | null
  notes: { notes: string[]; pages: string[] }
}

/** Errors cross the thread boundary as plain objects. */
export interface TaskError {
  code: ErrorCode | null
  message: string
  details?: unknown
}

const markdownNames = (names: Names): MarkdownNames => ({
  page: (id) => names.pages[id],
  user: (id) => names.users[id],
  file: (id) => names.files[id],
  database: (id) => names.databases[id],
})

export const noNames = (): Names => ({ pages: {}, users: {}, files: {}, databases: {} })

function contentBlock(numbered: Numbered, names: MarkdownNames): ContentBlock {
  const { block } = numbered
  return {
    id: block.id,
    checksum: checksum(block),
    type: block.type,
    markdown: blockToMarkdown(withNumber(numbered), { names }),
    children: contentBlocks(block.children, names),
  }
}

function contentBlocks(siblings: readonly TwigpageBlock[], names: MarkdownNames): ContentBlock[] {
  const counted = numbers(siblings)
  return siblings.map((block, index) => contentBlock({ block, number: counted[index]! }, names))
}

/** A block with everything in it, as reading the page shows it. */
function annotatedBlock(numbered: Numbered, names: MarkdownNames): string {
  const top = numbered.block
  return blocksToMarkdown([withNumber(numbered)], {
    names,
    // The number is only written into the copy that is shown; the checksum belongs to the block itself.
    annotate: (block) => marker(block.id, checksum(block.id === top.id ? top : block)),
  })
}

const marker = (id: string, sum: string | undefined): string => `<!-- block ${id}${sum ? ` ${sum}` : ''} -->`

function editOutput(state: Uint8Array, operations: BlockOperation[], open: boolean): EditOutput {
  let result: ReturnType<typeof applyOperations>
  try {
    result = applyOperations(state, { operations, markdownToBlocks: parseMarkdown, open })
  } catch (error) {
    if (error instanceof DocError && error.code === 'stale_block') return refused(state, error)
    throw error
  }
  const answer = editAnswer(result)
  return {
    refusal: null,
    update: result.update,
    answer,
    refs: references([...answer.changed.map(({ block }) => block), ...answer.shown]),
    totalBefore: countBlocks(result.before),
    removed: answer.removed.length + [...result.replaced].filter((id) => id in answer.checksums).length,
    text: editedText(result.before, result.after),
  }
}

function refused(state: Uint8Array, error: DocError): EditOutput {
  const { reason, find, stale, cell } = error.details as Refusal
  const blocks = stateToBlocks(state)
  return {
    refusal: {
      message: error.message,
      reason,
      ...(find === undefined ? {} : { find }),
      ...(cell ? { cell } : {}),
      stale: stale.map(({ blockId, current }) => ({
        blockId,
        current: current && (numberedBlock(blocks, blockId) ?? { block: current, number: null }),
      })),
    },
    refs: references([...stale.flatMap(({ current }) => current ?? []), ...(cell ? [cell] : [])]),
  }
}

/** What a cell holds, in a form that `old` takes. */
function cellNow(cell: TwigpageBlock, names: MarkdownNames): string {
  const items = (cell.content ?? []) as { type: string; text?: string }[]
  if (items.every((item) => item.type === 'text' && !item.text?.trim())) return ' The cell is empty now.'
  return ` The cell holds now: ${JSON.stringify(blockToMarkdown(cell, { names }).trim())}.`
}

function showRefusal({ message, reason, find, stale, cell }: EditRefusal, names: MarkdownNames): Results['refusal'] {
  const current = stale.flatMap((entry) => entry.current ?? [])
  const isName = find !== undefined && current.some(({ block }) => visibleText(block, names).includes(find))
  return {
    message: isName
      ? `${message} What you see there is, at least in part, the title of a page link or the text of a mention, a date or a formula, not text of the block. Give all of it in \`find\` as Markdown, for example [Title](page:<id>).`
      : `${message}${cell ? cellNow(cell, names) : ''}`,
    details: {
      reason,
      stale: stale.map(({ blockId, current: now }) => ({ blockId, current: now && contentBlock(now, names) })),
      markdown: current.map((block) => annotatedBlock(block, names)).join('\n'),
    },
  }
}

/**
 * The reader's plain-text fallback is a bug in the reader, not in the input: logged as an error (this runs in a worker
 * thread without the server's logger, so as one JSON line on stderr), so pages that lose their formatting are noticed.
 */
const logFallback = (error: unknown) =>
  console.error(
    JSON.stringify({
      level: 50,
      time: Date.now(),
      msg: 'Markdown reader failed; the text was kept without formatting',
      err: { type: (error as Error)?.name, message: (error as Error)?.message, stack: (error as Error)?.stack },
    }),
  )

/** Markdown of an operation; a parse failure is the caller's mistake. */
function parseMarkdown(markdown: string): TwigpagePartialBlock[] {
  try {
    return markdownToBlocks(markdown, { onError: logFallback })
  } catch (error) {
    throw new DocError('bad_request', `The Markdown cannot be read: ${(error as Error).message}`)
  }
}

function markdownNotes(texts: readonly string[], inline: readonly string[]): Results['notes'] {
  const notes = new Set<string>()
  const pages = new Set<string>()
  for (const text of texts)
    for (const id of linkedPageIds(markdownToBlocks(text, { onWarning: (note) => notes.add(note) }))) pages.add(id)
  for (const text of inline) for (const id of linkedPageIds(markdownToBlocks(text))) pages.add(id)
  return { notes: [...notes], pages: [...pages] }
}

const build = ({ blocks, markdown }: NewContent): Uint8Array =>
  blocksToState(markdown !== undefined ? parseMarkdown(markdown) : (blocks ?? []))

/** Refuses a document that needs a repair, so that the save repairs it (see `live.ts`). */
function derive(state: Uint8Array): Derived {
  const blocks = stateToBlocks(state)
  return { text: blocksToText(blocks, { pageLink: linkMark }), links: pageLinks(blocks) }
}

export function runTask(task: Task): Results[Task['kind']] {
  switch (task.kind) {
    case 'blocks': {
      // Readers get what can be shown, also before a broken document was repaired (see `live.ts`).
      const all = readableBlocks(stateToBlocks(task.state, true))
      const blocks = task.section === undefined ? all : sectionBlocks(all, task.section)
      return { blocks, refs: references(blocks) }
    }
    case 'render': {
      const names = markdownNames(task.names)
      if (task.format === 'blocks') return { blocks: contentBlocks(task.blocks, names) }
      if (task.format === 'outline') {
        // The line with id and checksum counts too: agents read it. Every checksum is equally long.
        const size = (block: TwigpageBlock) =>
          `${marker(block.id, '0123456789')}\n${blockToMarkdown(block, { names })}\n`.length
        return { outline: outlineOf(task.blocks, size) }
      }
      const annotate =
        task.format === 'annotated' ? (block: TwigpageBlock) => marker(block.id, checksum(block)) : undefined
      return { markdown: blocksToMarkdown(task.blocks, { names, ...(annotate ? { annotate } : {}) }) }
    }
    case 'derive':
      return derive(task.state)
    case 'validate':
      validateState(task.state)
      return null
    case 'repair':
      return repairUpdate(task.state)
    case 'build':
      return build(task)
    case 'create':
      return task.documents.map((content) => {
        const state = build(content)
        try {
          return { state, derived: derive(state) }
        } catch (error) {
          return { state, derived: null, problem: (error as Error).message }
        }
      })
    case 'edit':
      return editOutput(task.state, task.operations, task.open)
    case 'answer': {
      const { changed, shown, checksums } = task.answer
      const names = markdownNames(task.names)
      return {
        blocks: changed.map((block) => contentBlock(block, names)),
        markdown: blocksToMarkdown(shown, { names, annotate: ({ id }) => marker(id, checksums[id]) }),
      }
    }
    case 'restate': {
      const answer = restate(task.answer, stateToBlocks(task.state))
      return { answer, refs: references([...answer.changed.map(({ block }) => block), ...answer.shown]) }
    }
    case 'refusal':
      return showRefusal(task.refusal, markdownNames(task.names))
    case 'holds': {
      const blocks = stateToBlocks(task.state, true)
      return task.texts.every(({ id, hash }) => {
        const block = findBlock(blocks, id)
        return block !== null && writtenHash(block) === hash
      })
    }
    case 'replaceAll':
      return replaceAllUpdate(task.state, task.blocks)
    case 'restore':
      return restoreUpdate(task.state, task.version)
    case 'extract': {
      const { update, blocks, totalBefore } = extractBlocks(task.state, task.blockIds)
      return { update, blocks, totalBefore, removed: countBlocks(blocks), text: editedText(blocks, []) }
    }
    case 'append':
      return appendUpdate(task.state, task.blocks)
    case 'withLines':
      return withLines(task.state, task.lines)
    case 'fit':
      return fit(task.state, task.update)
    case 'mark':
      return markCommentUpdate(task.state, task.threadId, task.blockId, task.passage)
    case 'unmark':
      return unmarkCommentUpdate(task.state, task.threadId)
    case 'notes':
      return markdownNotes(task.texts, task.inline)
  }
}

export function toTaskError(error: unknown): TaskError {
  if (error instanceof DocError) return { code: error.code, message: error.message, details: error.details }
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
  return { code: null, message }
}
