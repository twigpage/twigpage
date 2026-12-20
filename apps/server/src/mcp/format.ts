import { createHash } from 'node:crypto'
import type { Database, Property, RelatedPage } from '@twigpage/schema/api'
import { ToolError } from './api.ts'

/** Names for ids that appear in property values. */
export interface Refs {
  pages: Record<string, { title: string }>
  users: Record<string, { name: string }>
  files: Record<string, { name: string }>
}
export const noRefs = (): Refs => ({ pages: {}, users: {}, files: {} })

const title = (text: string) => text.trim() || 'Untitled'
export const pageLine = (page: { id: string; title: string; icon?: string | null }) =>
  `${page.icon ? `${page.icon} ` : ''}${title(page.title)} (${page.id})`
export const path = (crumbs: readonly RelatedPage[]) => crumbs.map((crumb) => title(crumb.title)).join(' / ')

type Options = { options?: { id: string; name: string; group?: string }[] }
const optionName = (property: Property, id: unknown) =>
  (property.config as Options).options?.find((option) => option.id === id)?.name ?? String(id)

/** A property value as a person would read it. Ids stay visible where the model may need them for a change. */
export function readable(property: Property, value: unknown, refs: Refs): string {
  if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) return '—'
  switch (property.type) {
    case 'select':
    case 'status':
      return optionName(property, value)
    case 'multi_select':
      return (value as string[]).map((id) => optionName(property, id)).join(', ')
    case 'checkbox':
      return value ? 'yes' : 'no'
    case 'date': {
      const date = value as { start: string; end?: string | null }
      return date.end ? `${date.start} → ${date.end}` : date.start
    }
    case 'person':
    case 'created_by':
    case 'edited_by':
      return (Array.isArray(value) ? value : [value])
        .map((id: string) => `${refs.users[id]?.name ?? 'Unknown person'} (${id})`)
        .join(', ')
    case 'relation':
      return (value as string[])
        .map((id) => (refs.pages[id] ? `${title(refs.pages[id].title)} (${id})` : `hidden or deleted page`))
        .join(', ')
    case 'files':
      return (value as string[]).map((id) => `${refs.files[id]?.name ?? 'file'} (tp-file:${id})`).join(', ')
    case 'unique_id': {
      const prefix = (property.config as { prefix?: string }).prefix
      return prefix ? `${prefix}-${value}` : String(value)
    }
    case 'rollup': {
      const rollup = value as { kind: string; value?: unknown; values?: unknown[] }
      if (rollup.kind === 'list')
        return (
          (rollup.values ?? []).map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v))).join(', ') || '—'
        )
      if (rollup.value && typeof rollup.value === 'object') {
        const date = rollup.value as { start: string; end?: string | null }
        return date.end ? `${date.start} → ${date.end}` : date.start
      }
      return rollup.value === null || rollup.value === undefined ? '—' : String(rollup.value)
    }
    default:
      return String(value)
  }
}

/** All values of a row, one per line, in the order of the database. */
export function propertyLines(database: Database, values: Record<string, unknown>, refs: Refs): string[] {
  return database.properties.map((property) => `- ${property.name}: ${readable(property, values[property.id], refs)}`)
}

export function describeProperty(property: Property): string {
  const config = property.config as Options & Record<string, unknown>
  let detail = ''
  if (config.options) {
    const names = config.options.map((option) => (option.group ? `${option.name} [${option.group}]` : option.name))
    detail = names.length ? `; options: ${names.join(', ')}` : '; no options yet'
  }
  if (property.type === 'relation') detail = `; links to rows of database ${String(config['databaseId'])}`
  if (property.type === 'date' && config['withEnd']) detail = '; with end date'
  const readOnly = ['rollup', 'unique_id', 'created_time', 'created_by', 'edited_time', 'edited_by'].includes(
    property.type,
  )
  return `- ${property.name} (id ${property.id}, ${property.type}${readOnly ? ', read-only' : ''})${detail}`
}

// Large content in parts ----------------------------------------------------------------------------------------------

const MARKER = /^<!-- block (\S+) ([a-f0-9]{10}) -->$/
const ANY_MARKER = /^\s*<!-- block \S+ [a-f0-9]{10} -->\s*$/

export interface Part {
  text: string
  /** Index of the first and last top-level block in this part (from 0), and how many there are. */
  first: number
  last: number
  total: number
  nextCursor: string | null
}

/**
 * Splits annotated Markdown at top-level blocks. The cursor carries the position and a fingerprint of the whole page (the
 * checksums of all top-level blocks, which cover their children), so a later part notices any change in between.
 */
export function part(annotated: string, cursor: string | null, maxChars: number, keepMarkers: boolean): Part {
  const lines = annotated.split('\n')
  const blocks: string[][] = []
  const markers: string[] = []
  for (const line of lines) {
    if (MARKER.test(line) || blocks.length === 0) {
      blocks.push([])
      if (MARKER.test(line)) markers.push(line)
    }
    blocks.at(-1)!.push(line)
  }
  const segments = blocks.map((block) => block.join('\n'))
  const { start, end, nextCursor } = fitting(segments, markers, cursor, maxChars)
  let text = segments.slice(start, end).join('\n')
  if (!keepMarkers)
    text = text
      .split('\n')
      .filter((line) => !ANY_MARKER.test(line))
      .join('\n')
  return { text: text.replace(/\n+$/, ''), first: start, last: end - 1, total: segments.length, nextCursor }
}

/**
 * The entries that fit into one part, from the cursor on, at least one. `identity`: what must be the same for a later part
 * to fit to the earlier ones.
 */
export function fitting(
  entries: readonly string[],
  identity: readonly string[],
  cursor: string | null,
  maxChars: number,
): { start: number; end: number; nextCursor: string | null } {
  const fingerprint = createHash('sha256').update(identity.join('\n')).digest('base64url').slice(0, 12)
  let start = 0
  if (cursor) {
    const [index, print] = Buffer.from(cursor, 'base64url').toString('utf8').split('.')
    start = Number(index)
    if (!Number.isInteger(start) || start < 0 || !print)
      throw new ToolError('invalid_input', 'The cursor is not valid. Read the page again without a cursor.')
    if (print !== fingerprint || start >= entries.length)
      throw new ToolError(
        'conflict',
        'The content changed after you read the previous part, so the parts would not fit together. Read it again from the start without a cursor.',
      )
  }
  let end = start
  let size = 0
  while (end < entries.length) {
    const length = entries[end]!.length + 1
    if (end > start && size + length > maxChars) break
    size += length
    end++
  }
  const nextCursor = end < entries.length ? Buffer.from(`${end}.${fingerprint}`).toString('base64url') : null
  return { start, end, nextCursor }
}
