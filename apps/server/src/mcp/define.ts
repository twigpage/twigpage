import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { idInPageSegment } from '@twigpage/schema/api'
import { z } from 'zod'
import { AppError } from '../core/errors.ts'
import type { Note } from '../telemetry/index.ts'
import { type Session, ToolError } from './api.ts'

export type ToolResult = string | CallToolResult['content']

export interface Tool<S extends z.ZodObject = z.ZodObject> {
  name: string
  title: string
  description: string
  input: S
  /** Reads only. Tokens with the scope `read` get only these tools. */
  readOnly: boolean
  /** May remove or overwrite something (MCP `destructiveHint`). */
  destructive?: boolean
  /** Repeating the call with the same input changes nothing more (MCP `idempotentHint`). */
  idempotent?: boolean
  run(session: Session, input: z.output<S>): Promise<ToolResult>
}

/** Keeps the input type of each tool while the list holds tools of different shapes. */
export const tool = <S extends z.ZodObject>(definition: Tool<S>): Tool => definition as unknown as Tool

/** What to do next, by error code. The message of the API says what was wrong. */
const NEXT: Partial<Record<ToolError['code'], string>> = {
  not_found:
    'Check the id. Use search or list_pages to find pages; pages you have no access to look the same as missing ones.',
  forbidden: 'Your role on this page does not allow it. Ask a person with more rights, or leave it as it is.',
  bad_request: 'Correct the input and call the tool again.',
  invalid_input: 'Correct the input and call the tool again.',
  conflict: 'Read the current state again, then repeat the change.',
  rate_limited: 'Too many requests with this token. Wait a minute before the next call.',
  too_large: 'Send less at once, for example in several smaller calls.',
  unsupported_type: 'This kind of file or content is not accepted.',
  internal: 'Something went wrong on the server. Try again later; if it repeats, tell a person.',
}

function details(error: ToolError): string {
  if (error.code !== 'bad_request' || !Array.isArray(error.details)) return ''
  const lines = (error.details as { path?: string; message?: string }[])
    .slice(0, 10)
    .map((issue) => `- ${issue.path || '(input)'}: ${issue.message ?? ''}`)
  return lines.length ? `\n${lines.join('\n')}` : ''
}

export function errorResult(error: unknown): CallToolResult {
  const known =
    error instanceof ToolError
      ? error
      : error instanceof AppError
        ? new ToolError(error.code, error.message, error.details)
        : null
  if (!known) throw error
  const next = NEXT[known.code]
  return {
    isError: true,
    content: [{ type: 'text', text: `${known.message}${details(known)}${next ? `\n${next}` : ''}` }],
  }
}

export function register(server: McpServer, session: Session, definition: Tool): void {
  server.registerTool(
    definition.name,
    {
      title: definition.title,
      description: definition.description,
      inputSchema: definition.input,
      annotations: {
        title: definition.title,
        readOnlyHint: definition.readOnly,
        destructiveHint: definition.readOnly ? false : (definition.destructive ?? false),
        idempotentHint: definition.readOnly ? true : (definition.idempotent ?? false),
        openWorldHint: false,
      },
    },
    (args: unknown) =>
      session.ctx.telemetry.step({ kind: 'mcp.tool', name: definition.name }, (note) =>
        runTool(session, definition, args, note),
      ),
  )
}

async function runTool(session: Session, definition: Tool, args: unknown, note: Note): Promise<CallToolResult> {
  try {
    const result = await definition.run(session, args as never)
    return { content: typeof result === 'string' ? [{ type: 'text' as const, text: result }] : result }
  } catch (error) {
    if (error instanceof ToolError || error instanceof AppError) {
      note({ failed: error.code })
      return errorResult(error)
    }
    session.ctx.log.error({ err: error, tool: definition.name }, 'MCP tool failed')
    note({ failed: 'internal' })
    return errorResult(new ToolError('internal', 'The tool failed.'))
  }
}

// Inputs shared by several tools ------------------------------------------------------------------------------------

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const HEX32 = /(?:^|[-/])([0-9a-f]{32})(?:$|[?#])/i

const PAGE_ADDRESS = /\/p\/([^/?#\s]+)/

/** Ids as UUIDs; page addresses (`…/p/<title>-<id>`) are accepted as well, because models often have those. */
export function idFrom(value: string): string | null {
  // In an address the id of the page ends the path. The title in front of it may hold something that looks like an
  // id, and so may what follows the path (a view, a block).
  const segment = PAGE_ADDRESS.exec(value)?.[1]
  const inAddress = segment ? idInPageSegment(segment)?.id : undefined
  if (inAddress) return inAddress
  const uuid = UUID.exec(value)?.[0]
  if (uuid) return uuid.toLowerCase()
  const hex = HEX32.exec(value)?.[1]
  if (!hex) return null
  const h = hex.toLowerCase()
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/**
 * The id if the value is nothing but an id or an address with one. For places that also take names: a title such as
 * `Import 0190a1b2-…` is no id.
 */
export function onlyId(value: string): string | null {
  const text = value.trim()
  return /^(?:(?:https?:\/\/|page:|user:|tp-file:)\S+|[0-9a-f-]{32,36})$/i.test(text) ? idFrom(text) : null
}

export const anyId = (what: string) =>
  z
    .string()
    .min(1)
    .max(2000)
    .transform((value, issue) => {
      const id = idFrom(value)
      if (id) return id
      issue.addIssue({ code: 'custom', message: `${what} must be an id like 0190a1b2-…, as returned by other tools.` })
      return z.NEVER
    })

export const pageId = (description = 'Id of the page (or its address).') => anyId('The page').describe(description)
