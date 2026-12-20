import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { NoAnswer } from './http.ts'
import type { Monitor } from './monitor.ts'
import { errorText, sleep } from './util.ts'

/** What an agent reads from a tool answer. Tools answer with text, also for errors. */
export interface ToolAnswer {
  text: string
  outcome: 'ok' | 'stale' | 'refused' | 'internal' | 'limited'
}

export interface ReadBlock {
  id: string
  checksum: string
  /** Depth in the block tree, from 0. */
  depth: number
  markdown: string
}

const BLOCK_LINE = /^( *)<!-- block (\S+) ([a-f0-9]{10}) -->$/

/** Splits annotated Markdown at its block comments, the way docs/agents.md describes them. */
export function parseBlocks(text: string): ReadBlock[] {
  const blocks: ReadBlock[] = []
  for (const line of text.split('\n')) {
    const match = BLOCK_LINE.exec(line)
    if (match) blocks.push({ id: match[2]!, checksum: match[3]!, depth: match[1]!.length / 2, markdown: '' })
    else {
      const block = blocks.at(-1)
      if (!block) continue
      const own = line.slice(0, block.depth * 2).trim() === '' ? line.slice(block.depth * 2) : line
      block.markdown += (block.markdown ? '\n' : '') + own
    }
  }
  for (const block of blocks) block.markdown = block.markdown.replace(/\n+$/, '')
  return blocks
}

/** One agent: the official MCP client with its own token. */
export class McpAgent {
  readonly name: string
  readonly #url: string
  readonly #token: string
  readonly #monitor: Monitor
  #client: Client | null = null
  tools: string[] = []

  constructor(monitor: Monitor, url: string, name: string, token: string) {
    this.name = name
    this.#url = url
    this.#token = token
    this.#monitor = monitor
  }

  async #connected(): Promise<Client> {
    if (this.#client) return this.#client
    const client = new Client({ name: 'soak-test', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(`${this.#url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${this.#token}` } },
    })
    await client.connect(transport)
    this.tools = (await client.listTools()).tools.map((tool) => tool.name)
    this.#client = client
    return client
  }

  /** Calls a tool once. Throws `NoAnswer` when no answer arrived. Waits and repeats when the rate limit says so. */
  async call(name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
    for (;;) {
      const from = Date.now()
      let text: string
      let failed: boolean
      try {
        const client = await this.#connected()
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 })
        text = (result.content as { type: string; text?: string }[]).map((part) => part.text ?? '').join('\n')
        failed = result.isError === true
      } catch (error) {
        this.#client = null
        const status = (error as { code?: unknown }).code
        this.#monitor.failure({
          from,
          who: this.name,
          what: `mcp ${name}`,
          status: typeof status === 'number' && status > 0 ? status : 0,
          detail: errorText(error),
        })
        if (status === 429) {
          await sleep(5000)
          continue
        }
        throw new NoAnswer(`${name}: ${errorText(error)}`)
      }
      this.#monitor.time(`mcp ${name}`, Date.now() - from)
      if (!failed) return { text, outcome: 'ok' }
      if (text.includes('Too many requests')) {
        this.#monitor.count('agent rate limited')
        await sleep(5000)
        continue
      }
      if (text.startsWith('Nothing was changed: these blocks changed')) return { text, outcome: 'stale' }
      if (text.includes('Something went wrong on the server')) {
        this.#monitor.failure({ from, who: this.name, what: `mcp ${name}`, status: 500, detail: text })
        return { text, outcome: 'internal' }
      }
      return { text, outcome: 'refused' }
    }
  }

  /** Repeats a reading call until it is answered. */
  async read(name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
    for (let attempt = 0; ; attempt++) {
      try {
        const answer = await this.call(name, args)
        if (answer.outcome !== 'internal') return answer
      } catch (error) {
        if (!(error instanceof NoAnswer)) throw error
      }
      if (attempt > 120) throw new Error(`${this.name}: ${name} was never answered`)
      await sleep(1000)
    }
  }

  async close(): Promise<void> {
    await this.#client?.close()
    this.#client = null
  }
}
