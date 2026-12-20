import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { TestApp } from '../harness.ts'

export interface McpTestClient {
  client: Client
  /** Calls a tool and returns its text; `isError` tells whether the tool refused. */
  call(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean; result: CallToolResult }>
  /** Like `call`, but fails the test if the tool refused. */
  ok(name: string, args?: Record<string, unknown>): Promise<string>
  close(): Promise<void>
}

/** An MCP client of the official SDK that talks to the running test server over real HTTP. */
export async function mcpClient(app: TestApp, token: string): Promise<McpTestClient> {
  const transport = new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  const client = new Client({ name: 'twigpage-test', version: '1.0.0' })
  await client.connect(transport)
  const call: McpTestClient['call'] = async (name, args = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult
    const text = result.content.map((part) => (part.type === 'text' ? part.text : `[${part.type}]`)).join('\n')
    return { text, isError: result.isError === true, result }
  }
  return {
    client,
    call,
    async ok(name, args) {
      const { text, isError } = await call(name, args)
      if (isError) throw new Error(`${name} refused: ${text}`)
      return text
    },
    close: () => client.close(),
  }
}

/** Ids in a tool answer, in order: page lines end with `(<id>)`. */
export const ids = (text: string): string[] =>
  [...text.matchAll(/\(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/g)].map((m) => m[1]!)

/** Blocks of an annotated answer: id, checksum and the first line of text. */
export function blocks(text: string): { id: string; checksum: string; line: string }[] {
  const lines = text.split('\n')
  const out: { id: string; checksum: string; line: string }[] = []
  lines.forEach((line, i) => {
    const match = /^\s*<!-- block (\S+) ([a-f0-9]{10}) -->$/.exec(line)
    if (match) out.push({ id: match[1]!, checksum: match[2]!, line: (lines[i + 1] ?? '').trim() })
  })
  return out
}
