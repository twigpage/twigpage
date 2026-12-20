import { CONTENT_STEPS } from './agent-content.ts'
import { WIKI_STEPS } from './agent-wiki.ts'
import { NoAnswer } from './http.ts'
import type { Ledger, Mark } from './ledger.ts'
import { McpAgent, parseBlocks, type ReadBlock, type ToolAnswer } from './mcp.ts'
import { mustBeThere, type Run } from './rules.ts'
import { countOf, Random, sleep } from './util.ts'
import { AGENT_PAGES, type AgentAccount } from './world.ts'

const PAUSE_MS = 900
/** docs/agents.md: read the current block, check the edit, repeat it. An agent that fails this often gives up. */
const MAX_ATTEMPTS = 6

export type Operation = Record<string, unknown> & { op: string }
export interface Edit {
  operations: Operation[]
  /** Text of the blocks the edit removes or replaces, as the agent read them, and what stays of it. */
  removes?: { text: string; keep: string }
  /** Kind of each new block, in order, for the record. */
  kinds?: string[]
}
/** Builds the edit from the blocks as they are now, or null if it makes no sense any more. */
export type Plan = (blocks: ReadBlock[]) => Edit | null

export const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/

export const subtreeText = (blocks: readonly ReadBlock[], index: number): string => {
  const depth = blocks[index]!.depth
  let last = index + 1
  while (last < blocks.length && blocks[last]!.depth > depth) last++
  return blocks
    .slice(index, last)
    .map((block) => block.markdown)
    .join('\n')
}

export class Agent {
  readonly name: string
  readonly run: Run
  readonly account: AgentAccount
  /** From 0. */
  readonly index: number
  readonly mcp: McpAgent
  readonly random: Random

  constructor(run: Run, url: string, account: AgentAccount, index: number) {
    this.run = run
    this.account = account
    this.index = index
    this.name = account.name
    this.mcp = new McpAgent(run.monitor, url, account.name, account.token)
    this.random = new Random(run.seed, account.name)
  }

  async work(): Promise<void> {
    const steps = { ...CONTENT_STEPS, ...WIKI_STEPS }
    const weights = Object.fromEntries(Object.entries(steps).map(([name, step]) => [name, step.weight]))
    while (!this.run.stopping) {
      const name = this.random.weighted(weights)
      await steps[name]!.run(this)
      this.run.monitor.count(`agent step ${name}`)
      await sleep(this.random.around(PAUSE_MS))
    }
    await this.mcp.close()
  }

  /** Calls a tool once. Null when no answer came: whether it was done is open. */
  async ask(tool: string, args: Record<string, unknown>): Promise<ToolAnswer | null> {
    try {
      return await this.mcp.call(tool, args)
    } catch (error) {
      if (error instanceof NoAnswer) return null
      throw error
    }
  }

  // Reading and editing pages ------------------------------------------------------------------------------------------

  page(): string {
    return this.run.world.pages[this.random.pick(AGENT_PAGES)]
  }

  mark(pageId: string, note = ''): Mark {
    return this.run.ledger.create(this.name, 'agent', pageId, note)
  }

  async read(pageId: string): Promise<ReadBlock[]> {
    for (let attempt = 0; ; attempt++) {
      const before = Date.now()
      const expected = mustBeThere(this.run, pageId, before)
      const restore = this.restoreOf(pageId)
      const answer = await this.mcp.read('get_page', { pageId, maxChars: 200_000 })
      if (answer.outcome !== 'ok' || /\[More content follows/.test(answer.text)) {
        if (attempt < 5) {
          await sleep(500)
          continue
        }
        throw new Error(`${this.name} cannot read page ${pageId}: ${answer.text.slice(0, 300)}`)
      }
      const blocks = parseBlocks(answer.text)
      // A restore in between decides anew what has to be there; the next read knows.
      this.verify(pageId, blocks, this.restoreOf(pageId) === restore ? expected : [])
      return blocks
    }
  }

  /** Changes when a restore of this page begins and when it ends. */
  restoreOf(pageId: string): string {
    const { restore, world } = this.run
    return pageId === world.pages.restored ? `${restore?.startedAt} ${restore?.endedAt}` : ''
  }

  /** Everything confirmed before this read must be in it once. Checked at every read, not only at the end. */
  verify(pageId: string, blocks: ReadBlock[], expected: Mark[]): void {
    const text = blocks.map((block) => block.markdown).join('\n')
    for (const mark of expected) {
      if (mark.removals.length > 0) continue
      const count = countOf(text, mark.text)
      if (count !== 1)
        this.run.records.violation(
          count === 0 ? 'confirmed text missing when read' : 'text doubled when read',
          `${mark.text} by ${mark.by} (${mark.note}) ${count} times on ${pageId}, confirmed ${Date.now() - mark.confirmedAt!} ms ago, read by ${this.name}`,
        )
    }
    const ids = blocks.map((block) => block.id)
    if (new Set(ids).size !== ids.length)
      this.run.records.violation(
        'block id twice',
        `${pageId}: ${ids.filter((id, at) => ids.indexOf(id) !== at).join(' ')}`,
      )
  }

  /** Reads, edits, and follows the documented way when somebody was faster. */
  async edit(pageId: string, adds: Mark[], plan: Plan): Promise<boolean> {
    let blocks = await this.read(pageId)
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const edit = plan(blocks)
      if (!edit) break
      const removing = edit.removes ? this.run.ledger.removing(this.name, edit.removes.text, edit.removes.keep) : null
      const from = Date.now()
      const answer = await this.ask('edit_page', { pageId, operations: edit.operations })
      const outcome = answer?.outcome ?? 'no answer'
      this.run.records.event(this.name, `edit ${outcome}`, { pageId, from, operations: edit.operations })
      if (outcome !== 'stale' && outcome !== 'refused') this.run.records.editors.add(`${pageId}/${this.name}`)
      if (answer?.outcome === 'ok') {
        this.run.ledger.confirm(...adds)
        removing?.settle()
        this.recordBlocks(pageId, answer.text, adds, edit.kinds)
        return true
      }
      if (answer?.outcome === 'stale') {
        this.run.monitor.count('agent edits refused as outdated')
        removing?.cancel()
        // The answer holds the current blocks, but the edit may touch others too: read again, as the tool text says.
        const current = parseBlocks(answer.text)
        const gone = answer.text.includes('no longer exists')
        if (gone || edit.operations.length > 1) blocks = await this.read(pageId)
        else
          blocks = blocks.map((block) => {
            const fresh = current.find((other) => other.id === block.id)
            return fresh ? { ...fresh, depth: block.depth } : block
          })
        continue
      }
      if (answer?.outcome === 'refused') {
        // For example: the block after which to insert is gone. Nothing was changed; start over with a fresh look.
        this.run.monitor.count('agent edits refused')
        removing?.cancel()
        // Somebody removed the block between the look and the edit. Then it must be gone at the next look as well.
        const missing = answer.text.match(/"([^"]+)" is not on the page/)?.[1]
        if (
          !missing &&
          !/does not exist|exactly once|not found|occurs|into itself|after itself|has no text/i.test(answer.text)
        )
          this.run.records.violation('unexpected refusal', `${this.name} edit_page: ${answer.text.slice(0, 300)}`)
        const restore = this.restoreOf(pageId)
        blocks = await this.read(pageId)
        if (missing && this.restoreOf(pageId) === restore && blocks.some((block) => block.id === missing))
          this.run.records.violation('refused for a block that is there', `${this.name} edit_page: ${missing}`)
        continue
      }
      return this.#afterUnclearEdit(pageId, adds, removing, answer !== null)
    }
    for (const mark of adds) mark.state = 'refused'
    return false
  }

  /** No answer, or "something went wrong": look whether the edit is there. Never half of it, never repeated blindly. */
  async #afterUnclearEdit(
    pageId: string,
    adds: Mark[],
    removing: ReturnType<Ledger['removing']> | null,
    answered: boolean,
  ): Promise<boolean> {
    const blocks = await this.read(pageId)
    const text = blocks.map((block) => block.markdown).join('\n')
    const present = adds.filter((mark) => text.includes(mark.text) || mark.removals.length > 0)
    const applied =
      adds.length > 0 ? present.length > 0 : (removing?.marks.every((mark) => !text.includes(mark.text)) ?? false)
    if (present.length > 0 && present.length < adds.length)
      this.run.records.violation(
        'half an edit',
        `${this.name} on ${pageId}: ${present.map((m) => m.text).join(' ')} of ${adds.map((m) => m.text).join(' ')}`,
      )
    this.run.monitor.count(
      `agent edits ${answered ? 'answered with an error' : 'without answer'}, ${applied ? 'applied' : 'not applied'}`,
    )
    if (applied) {
      this.run.ledger.confirm(...adds)
      removing?.settle()
      for (const block of blocks)
        if (adds.some((mark) => block.markdown.includes(mark.text)))
          this.run.records.agentBlocks.get(block.id)?.checksums.push(block.checksum)
    } else {
      for (const mark of adds) mark.state = 'refused'
      removing?.cancel()
    }
    return applied
  }

  recordBlocks(pageId: string, answer: string, adds: Mark[], kinds?: string[]): void {
    for (const block of parseBlocks(answer)) {
      const known = this.run.records.agentBlocks.get(block.id)
      if (known) known.checksums.push(block.checksum)
      else if (adds.some((mark) => block.markdown.includes(mark.text)) && kinds)
        this.run.records.agentBlocks.set(block.id, {
          pageId,
          kind: kinds.length === 1 ? kinds[0]! : 'mixed',
          checksums: [block.checksum],
        })
    }
  }
}
