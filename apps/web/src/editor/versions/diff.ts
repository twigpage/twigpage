/**
 * Block-level comparison of two versions of a page. BlockNote's own comparison needs Yjs 14, so we compare the block
 * trees ourselves: blocks are matched by their id, which stays the same across edits, moves and restores.
 */

/** The parts of a BlockNote block the comparison looks at. */
export interface DiffBlock {
  id: string
  type: string
  props?: Record<string, unknown>
  content?: unknown
  children?: readonly DiffBlock[]
}

export type BlockChange = 'added' | 'changed' | 'moved'

export interface WordSegment {
  kind: 'same' | 'added' | 'removed'
  text: string
}

export interface RemovedBlock {
  block: DiffBlock
  text: string
  /** The removed block is shown after this block of the newer version, or first in `parentId` if null. */
  afterId: string | null
  parentId: string | null
}

export interface BlockDiff {
  /** Status of blocks of the newer version; unchanged blocks are left out. */
  changes: Map<string, BlockChange>
  /** Word changes of blocks whose text changed. */
  words: Map<string, WordSegment[]>
  removed: RemovedBlock[]
  summary: { added: number; changed: number; removed: number; moved: number }
}

/** Marks one inline item that is not text (a mention, inline math), so text offsets match the editor's positions. */
export const OBJECT_CHAR = '￼'

/** Plain text of a block's own content, one character per inline object and per line break. */
export function blockText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const item of content as unknown[]) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (record['type'] === 'text') text += String(record['text'] ?? '')
    else if (record['type'] === 'link') text += blockText(record['content'])
    else text += OBJECT_CHAR
  }
  return text
}

/** Whether the content can be compared word by word (tables are compared as a whole). */
const hasInlineText = (content: unknown): boolean => typeof content === 'string' || Array.isArray(content)

interface Placed {
  block: DiffBlock
  parentId: string | null
  /** Id of the previous sibling, null for the first child. */
  previousId: string | null
}

function flatten(blocks: readonly DiffBlock[], parentId: string | null = null, out: Placed[] = []): Placed[] {
  let previousId: string | null = null
  for (const block of blocks) {
    out.push({ block, parentId, previousId })
    flatten(block.children ?? [], block.id, out)
    previousId = block.id
  }
  return out
}

const ownState = (block: DiffBlock) => JSON.stringify([block.type, block.props ?? {}, block.content ?? null])

/** Ids of `a` and `b` that are in the same relative order in both, as a longest common subsequence. */
function stableIds(a: readonly string[], b: readonly string[]): Set<string> {
  // Both lists hold the same ids once each, so the longest common subsequence is the longest increasing subsequence
  // of the old positions in new order. That stays fast for pages with thousands of blocks.
  const position = new Map(a.map((id, index) => [id, index]))
  const sequence = b.map((id) => position.get(id)!)
  const tails: number[] = []
  const tailIndex: number[] = []
  const previous = new Array<number>(sequence.length).fill(-1)
  for (let i = 0; i < sequence.length; i++) {
    const value = sequence[i]!
    let low = 0
    let high = tails.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (tails[mid]! < value) low = mid + 1
      else high = mid
    }
    tails[low] = value
    tailIndex[low] = i
    previous[i] = low > 0 ? tailIndex[low - 1]! : -1
  }
  const stable = new Set<string>()
  for (let i = tailIndex[tails.length - 1] ?? -1; i >= 0; i = previous[i]!) stable.add(b[i]!)
  return stable
}

/**
 * Compares the older version `baseline` with the newer version `target`. Blocks that exist in both but changed type,
 * properties or content are `changed`; blocks that changed their position relative to the others are `moved`.
 */
export function diffBlocks(baseline: readonly DiffBlock[], target: readonly DiffBlock[]): BlockDiff {
  const before = flatten(baseline)
  const after = flatten(target)
  const beforeById = new Map(before.map((placed) => [placed.block.id, placed]))
  const afterIds = new Set(after.map((placed) => placed.block.id))

  const common = (list: Placed[], other: Set<string> | Map<string, Placed>) =>
    list.filter((placed) => other.has(placed.block.id)).map((placed) => placed.block.id)
  const stable = stableIds(common(before, afterIds), common(after, beforeById))

  const changes = new Map<string, BlockChange>()
  const words = new Map<string, WordSegment[]>()
  const summary = { added: 0, changed: 0, removed: 0, moved: 0 }
  for (const { block, parentId } of after) {
    const old = beforeById.get(block.id)
    if (!old) {
      changes.set(block.id, 'added')
      summary.added++
      continue
    }
    if (ownState(old.block) !== ownState(block)) {
      changes.set(block.id, 'changed')
      summary.changed++
      if (hasInlineText(block.content) && hasInlineText(old.block.content)) {
        const segments = diffWords(blockText(old.block.content), blockText(block.content))
        if (segments.some((segment) => segment.kind !== 'same')) words.set(block.id, segments)
      }
      continue
    }
    if (!stable.has(block.id) || old.parentId !== parentId) {
      changes.set(block.id, 'moved')
      summary.moved++
    }
  }

  const removed: RemovedBlock[] = []
  for (const { block, parentId, previousId } of before) {
    if (afterIds.has(block.id)) continue
    // Children of a removed block are shown inside it, not on their own.
    if (parentId !== null && !afterIds.has(parentId) && beforeById.has(parentId)) continue
    summary.removed++
    removed.push({
      block,
      text: describeRemoved(block),
      afterId: nearestKeptSibling(previousId, beforeById, afterIds),
      parentId: parentId !== null && afterIds.has(parentId) ? parentId : null,
    })
  }
  return { changes, words, removed, summary }
}

function nearestKeptSibling(id: string | null, byId: Map<string, Placed>, kept: Set<string>): string | null {
  let current = id
  while (current !== null) {
    if (kept.has(current)) return current
    current = byId.get(current)?.previousId ?? null
  }
  return null
}

/** Text of a removed block with its children, for showing it struck through. */
function describeRemoved(block: DiffBlock): string {
  const own = blockText(block.content).replaceAll(OBJECT_CHAR, '…')
  const children = (block.children ?? []).map(describeRemoved).filter(Boolean)
  return [own, ...children].filter(Boolean).join('\n')
}

/** Splits text into words and the spaces between them, keeping every character. */
export function tokenize(text: string): string[] {
  return text.match(/\s+|[^\s]+/g) ?? []
}

/** Above this many token pairs the texts are shown as replaced instead of compared word by word. */
const MAX_CELLS = 400_000

export function diffWords(before: string, after: string): WordSegment[] {
  if (before === after) return before ? [{ kind: 'same', text: before }] : []
  const a = tokenize(before)
  const b = tokenize(after)
  const segments: WordSegment[] =
    a.length * b.length > MAX_CELLS
      ? [
          { kind: 'removed', text: before },
          { kind: 'added', text: after },
        ]
      : lcs(a, b).map((s) => ({ kind: s.kind, text: s.value }))
  return mergeSegments(groupChanges(segments))
}

/**
 * Spaces that happen to match between two changed words would split one replacement into many small ones. A run of
 * changes therefore swallows such spaces and is shown as one removed and one added part.
 */
function groupChanges(segments: WordSegment[]): WordSegment[] {
  const out: WordSegment[] = []
  let removed = ''
  let added = ''
  const flush = () => {
    // Space both sides end with is not part of the change.
    const tail = /\s+$/.exec(removed)?.[0] ?? ''
    const shared =
      tail && added.endsWith(tail) && removed.length > tail.length && added.length > tail.length ? tail : ''
    if (shared) {
      removed = removed.slice(0, -shared.length)
      added = added.slice(0, -shared.length)
    }
    if (removed) out.push({ kind: 'removed', text: removed })
    if (added) out.push({ kind: 'added', text: added })
    if (shared) out.push({ kind: 'same', text: shared })
    removed = ''
    added = ''
  }
  segments.forEach((segment, index) => {
    if (segment.kind === 'removed') removed += segment.text
    else if (segment.kind === 'added') added += segment.text
    else {
      const inRun = (removed || added) && /^\s+$/.test(segment.text) && segments[index + 1]?.kind !== 'same'
      if (inRun && index < segments.length - 1) {
        removed += segment.text
        added += segment.text
      } else {
        flush()
        out.push(segment)
      }
    }
  })
  flush()
  return out
}

function mergeSegments(segments: WordSegment[]): WordSegment[] {
  const out: WordSegment[] = []
  for (const segment of segments) {
    if (!segment.text) continue
    const last = out[out.length - 1]
    if (last && last.kind === segment.kind) last.text += segment.text
    else out.push({ ...segment })
  }
  return out
}

/** Longest common subsequence as a list of kept, removed (only in `a`) and added (only in `b`) items. */
export function lcs(
  a: readonly string[],
  b: readonly string[],
): { kind: 'same' | 'removed' | 'added'; value: string }[] {
  const n = a.length
  const m = b.length
  // Lengths of the common subsequence of the suffixes a[i..] and b[j..].
  const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
  const out: { kind: 'same' | 'removed' | 'added'; value: string }[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', value: a[i]! })
      i++
      j++
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) out.push({ kind: 'removed', value: a[i++]! })
    else out.push({ kind: 'added', value: b[j++]! })
  }
  while (i < n) out.push({ kind: 'removed', value: a[i++]! })
  while (j < m) out.push({ kind: 'added', value: b[j++]! })
  return out
}
