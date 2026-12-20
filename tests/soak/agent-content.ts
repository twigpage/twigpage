import { type Agent, subtreeText } from './agents.ts'
import { marksIn } from './ledger.ts'
import { parseBlocks, type ReadBlock, type ToolAnswer } from './mcp.ts'
import { end } from './records.ts'
import { mustBeThere } from './rules.ts'
import { notesOf, SHARED_BLOCK, TABLE_BLOCK, TYPIST_KEYS } from './world.ts'

/** What agents do with the content of pages. */

export interface Step {
  /** How often, compared with the other steps. */
  weight: number
  run(agent: Agent): Promise<void>
}

/** Top-level blocks made by agents with nothing of a person in them, as positions in the list. */
function agentBlocks(agent: Agent, blocks: readonly ReadBlock[]): number[] {
  return blocks.flatMap((block, index) => {
    if (block.depth > 0 || !agent.run.records.agentBlocks.has(block.id)) return []
    const marks = marksIn(subtreeText(blocks, index)).map((mark) => agent.run.ledger.get(mark))
    return marks.length > 0 && marks.every((mark) => mark?.channel === 'agent') ? [index] : []
  })
}

const topLevel = (blocks: readonly ReadBlock[]) => blocks.filter((block) => block.depth === 0)

/** A new block of some kind with a mark (a nested one has two). */
function newBlock(agent: Agent, pageId: string) {
  const mark = agent.mark(pageId, 'new block')
  const text = mark.text
  const kind = agent.random.weighted({
    paragraph: 8,
    heading: 2,
    bullet: 3,
    nested: 2,
    todo: 4,
    quote: 2,
    code: 2,
    table: 1,
    diagram: 1,
    callout: 2,
  })
  const marks = kind === 'nested' ? [mark, agent.mark(pageId, 'nested block')] : [mark]
  const markdown = {
    paragraph: `Note ${text} by ${agent.name} with *some* **bold** words and a [link](https://example.com/${agent.index}).`,
    heading: `### Finding ${text}`,
    bullet: `- Point ${text}`,
    nested: `- Point ${text}\n  - Detail ${marks[1]?.text}`,
    todo: `- [ ] Check ${text}`,
    quote: `> Quote ${text}`,
    code: `\`\`\`python\nprint("${text}")\n\`\`\``,
    table: `| Name | Value |\n| --- | --- |\n| ${text} | ${agent.random.int(1000)} |`,
    diagram: `\`\`\`mermaid\ngraph TD\n  Start-->${text}\n\`\`\``,
    callout: `:::callout\nMind ${text}\n:::`,
  }[kind]
  return { markdown, marks, kinds: [kind] }
}

async function insert(agent: Agent): Promise<void> {
  const pageId = agent.page()
  const block = newBlock(agent, pageId)
  await agent.edit(pageId, block.marks, (blocks) => ({
    operations: [{ op: 'insert', after: agent.random.pick(topLevel(blocks)).id, markdown: block.markdown }],
    kinds: block.kinds,
  }))
}

async function append(agent: Agent): Promise<void> {
  const pageId = agent.page()
  const block = newBlock(agent, pageId)
  await agent.edit(pageId, block.marks, () => ({
    operations: [{ op: 'append', markdown: block.markdown }],
    kinds: block.kinds,
  }))
}

/** Writes a block of an agent anew: keeps its marks or drops them on purpose, and adds one. */
async function replaceAgentBlock(agent: Agent): Promise<void> {
  const pageId = agent.page()
  const mark = agent.mark(pageId, 'block replaced by an agent')
  const drop = agent.random.next() < 0.4
  let target: string | null = null
  await agent.edit(pageId, [mark], (blocks) => {
    const own = agentBlocks(agent, blocks)
    const index = target ? own.find((at) => blocks[at]!.id === target) : own.length ? agent.random.pick(own) : undefined
    if (index === undefined) return null
    const block = blocks[index]!
    target = block.id
    // What is nested in the block stays as it is. Only in a list item it is indented in Markdown, which `parseBlocks`
    // needs to see that it is nested.
    const text = block.markdown
    const item = (blocks[index + 1]?.depth ?? 0) > 0 ? '- ' : ''
    const keep = drop ? '' : marksIn(text).join(' ')
    const markdown = `${item}Rewritten ${keep} ${mark.text} by ${agent.name}.`
    return {
      operations: [{ op: 'replace', blockId: block.id, checksum: block.checksum, markdown }],
      removes: { text, keep },
    }
  })
}

/** Replaces a block a person is typing in, with everything it had when the agent read it, plus a mark in front. */
async function replacePeopleBlock(agent: Agent): Promise<void> {
  const pageId = agent.page()
  const mark = agent.mark(pageId, "in front of a person's text, by replace")
  const notes = notesOf(agent.random.pick(TYPIST_KEYS))
  await agent.edit(pageId, [mark], (blocks) => {
    const block = blocks.find((other) => other.markdown.includes(notes))
    if (!block) return null
    const markdown = block.markdown.replace(notes, `${mark.text} ${notes}`)
    return { operations: [{ op: 'replace', blockId: block.id, checksum: block.checksum, markdown }] }
  })
}

/** Puts a mark in front of a text, without a checksum, while people type at the end of the same block. */
async function replaceText(agent: Agent): Promise<void> {
  const pageId = agent.page()
  const mark = agent.mark(pageId, 'by replace_text')
  const where = agent.random.next()
  const notes = notesOf(agent.random.pick(TYPIST_KEYS))
  await agent.edit(pageId, [mark], (blocks) => {
    let block: ReadBlock | undefined
    let find = ''
    if (where < 0.5) {
      find = notes
      block = blocks.find((other) => other.markdown.includes(notes))
    } else if (where < 0.7) {
      find = 'Everybody types here'
      block = blocks.find((other) => other.id === SHARED_BLOCK)
    } else {
      const own = agentBlocks(agent, blocks).filter((at) => !/^(```|\||:::)/.test(blocks[at]!.markdown))
      if (own.length === 0) return null
      block = blocks[agent.random.pick(own)]!
      find = marksIn(block.markdown)[0] ?? ''
    }
    if (!block || !find) return null
    return { operations: [{ op: 'replace_text', blockId: block.id, find, replace: `${mark.text} ${find}` }] }
  })
}

/** Writes the whole table again with a new value in the agents' row, while people type into other cells. */
async function editTable(agent: Agent): Promise<void> {
  const pageId = agent.page()
  const mark = agent.mark(pageId, 'table cell by an agent')
  await agent.edit(pageId, [mark], (blocks) => {
    const block = blocks.find((other) => other.id === TABLE_BLOCK)
    const lines = block?.markdown.split('\n') ?? []
    const at = lines.findIndex((line) => /^\|\s*Agents\s*\|/.test(line))
    if (!block || at === -1) return null
    const cells = lines[at]!.split('|')
    const old = cells[2]!
    cells[2] = ` ${mark.text} `
    lines[at] = cells.join('|')
    return {
      operations: [{ op: 'replace', blockId: block.id, checksum: block.checksum, markdown: lines.join('\n') }],
      removes: { text: old, keep: '' },
    }
  })
}

/** Some blocks always stay, so that there is something to work with. */
const ENOUGH_BLOCKS = 6

async function remove(agent: Agent): Promise<void> {
  await agent.edit(agent.page(), [], (blocks) => {
    const own = agentBlocks(agent, blocks)
    if (own.length < ENOUGH_BLOCKS) return null
    const index = agent.random.pick(own)
    const block = blocks[index]!
    return {
      operations: [{ op: 'delete', blockId: block.id, checksum: block.checksum }],
      removes: { text: subtreeText(blocks, index), keep: '' },
    }
  })
}

async function moveBlock(agent: Agent): Promise<void> {
  await agent.edit(agent.page(), [], (blocks) => {
    const own = agentBlocks(agent, blocks)
    if (own.length === 0) return null
    const block = blocks[agent.random.pick(own)]!
    const after = agent.random.pick(topLevel(blocks).filter((other) => other.id !== block.id))
    return { operations: [{ op: 'move', blockId: block.id, after: agent.random.next() < 0.1 ? null : after.id }] }
  })
}

/** Several operations in one call: all of them or none. */
async function batch(agent: Agent): Promise<void> {
  const pageId = agent.page()
  const [first, second, third] = [1, 2, 3].map(() => agent.mark(pageId, 'several operations at once')) as [
    ReturnType<Agent['mark']>,
    ReturnType<Agent['mark']>,
    ReturnType<Agent['mark']>,
  ]
  await agent.edit(pageId, [first, second, third], (blocks) => {
    const own = agentBlocks(agent, blocks)
    if (own.length < ENOUGH_BLOCKS) return null
    const index = agent.random.pick(own)
    const victim = blocks[index]!
    const after = agent.random.pick(topLevel(blocks).filter((block) => block.id !== victim.id))
    return {
      operations: [
        { op: 'insert', after: after.id, markdown: `Batch one ${first.text}` },
        { op: 'append', markdown: `Batch two ${second.text}` },
        { op: 'delete', blockId: victim.id, checksum: victim.checksum },
        { op: 'insert', after: null, markdown: `Batch three ${third.text}` },
      ],
      removes: { text: subtreeText(blocks, index), keep: '' },
      kinds: ['paragraph'],
    }
  })
}

/** Ticks or unticks a to-do of an agent. Several agents may do so at once: the last one wins. */
async function checkTask(agent: Agent): Promise<void> {
  const pageId = agent.page()
  const { records } = agent.run
  const blocks = await agent.read(pageId)
  const tasks = blocks.filter(
    (block) => records.agentBlocks.get(block.id)?.kind === 'todo' && /^- \[[ x]\]/.test(block.markdown),
  )
  if (tasks.length === 0) return
  const block = agent.random.pick(tasks)
  const checked = agent.random.next() < 0.5
  const before = block.markdown.startsWith('- [x]')
  const write = records.writes(records.checks, `${pageId}/${block.id}`, before).begin(agent.name, checked)
  const operations = [{ op: 'set_props', blockId: block.id, props: { checked } }]
  const answer = await agent.ask('edit_page', { pageId, operations })
  if (answer?.outcome === 'ok') {
    end(write, 'acked')
    agent.recordBlocks(pageId, answer.text, [])
    return
  }
  // Without an answer the change may have happened. The next answered read ends the uncertainty about when.
  const unclear = !answer || answer.outcome === 'internal'
  if (unclear) await agent.read(pageId)
  end(write, unclear ? 'unknown' : 'refused')
}

/** Reads a long page in small parts. The tool refuses a later part when the page has changed in between. */
async function readInParts(agent: Agent): Promise<void> {
  const pageId = agent.page()
  const expected = mustBeThere(agent.run, pageId, Date.now())
  let cursor: string | undefined
  let text = ''
  for (let part = 0; part < 200; part++) {
    const answer: ToolAnswer = await agent.mcp.read('get_page', {
      pageId,
      maxChars: 2000,
      ...(cursor ? { cursor } : {}),
    })
    if (answer.outcome !== 'ok') {
      agent.run.monitor.count('agent reads in parts ended by a change')
      return
    }
    text += `${answer.text.replace(/\n\n\[More content follows[^\n]*$/, '')}\n`
    cursor = /with cursor "([^"]+)"\.\]/.exec(answer.text)?.[1]
    if (!cursor) break
  }
  agent.verify(pageId, parseBlocks(text), expected)
  agent.run.monitor.count('agent reads in parts completed')
}

export const CONTENT_STEPS: Record<string, Step> = {
  insert: { weight: 16, run: insert },
  append: { weight: 4, run: append },
  replaceAgentBlock: { weight: 10, run: replaceAgentBlock },
  replacePeopleBlock: { weight: 6, run: replacePeopleBlock },
  replaceText: { weight: 9, run: replaceText },
  editTable: { weight: 3, run: editTable },
  remove: { weight: 11, run: remove },
  moveBlock: { weight: 7, run: moveBlock },
  batch: { weight: 4, run: batch },
  checkTask: { weight: 3, run: checkTask },
  readInParts: { weight: 2, run: readInParts },
}
