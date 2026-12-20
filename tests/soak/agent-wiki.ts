import { createHash } from 'node:crypto'
import type { Step } from './agent-content.ts'
import { type Agent, UUID } from './agents.ts'
import { marksIn } from './ledger.ts'
import { parseBlocks, type ToolAnswer } from './mcp.ts'
import { emptyValue, end, type TreePage, type Write } from './records.ts'
import { mustBeThere } from './rules.ts'
import { AGENT_PAGES, SHARED_BLOCK, TAGS_OF } from './world.ts'

/** What agents do around the content: pages in the tree, comments, properties, search, versions, files. */

/** Ends a write by its answer. Null or an error of the server means that nobody knows. */
export function settle(write: Write<unknown>, answer: ToolAnswer | null): void {
  if (!answer || answer.outcome === 'internal') end(write, 'unknown')
  else end(write, answer.outcome === 'ok' ? 'acked' : 'refused')
}

// Tree ---------------------------------------------------------------------------------------------------------------

/** Pages made by agents that others may move or use as a parent. */
const treePages = (agent: Agent) =>
  [...agent.run.records.pages.values()].filter((page) => page.agent && !page.temporary)

/** Creates a page and finds out whether it exists when the answer was lost. */
async function makePage(agent: Agent, parentId: string, temporary: boolean): Promise<TreePage | null> {
  const name = agent.mark('title', 'title of a page')
  const content = agent.mark('new page', 'content of a page')
  const title = `Page ${name.text}`
  const markdown = `# ${title}\n\nCreated by ${agent.name} with ${content.text}.\n\n- one\n- two`
  const answer = await agent.ask('create_page', { title, parentId, markdown })
  let id = answer?.outcome === 'ok' ? UUID.exec(answer.text)?.[0] : undefined
  if (answer?.outcome === 'refused') {
    agent.run.records.violation('page not created', `${agent.name} below ${parentId}: ${answer.text.slice(0, 200)}`)
  } else if (!id) {
    const found = await agent.mcp.read('search', { query: name.text, titlesOnly: true, limit: 50 })
    const lines = found.text.split('\n').filter((line) => line.startsWith('- ') && line.includes(title))
    if (lines.length > 1) agent.run.records.violation('page created twice', lines.join(' '))
    id = UUID.exec(lines[0] ?? '')?.[0]
    agent.run.monitor.count(`agent pages without answer, ${id ? 'created' : 'not created'}`)
  }
  if (!id) {
    name.state = 'refused'
    content.state = 'refused'
    return null
  }
  content.pageId = id
  agent.run.ledger.confirm(name, content)
  return agent.run.records.addPage({
    id,
    by: agent.name,
    byUserId: agent.account.userId,
    agent: true,
    contentMark: content.text,
    temporary,
    parentId,
    title,
  })
}

async function createPage(agent: Agent): Promise<void> {
  const parents = [...agent.run.world.folders, ...treePages(agent).map((page) => page.id)]
  await makePage(agent, agent.random.pick(parents), false)
}

/** Moves any page under any other. Agents do it at once, so a loop would be easy to make: the server must refuse it. */
async function movePage(agent: Agent): Promise<void> {
  const pages = treePages(agent)
  if (pages.length < 2) return
  const page = agent.random.pick(pages)
  const targets = [...agent.run.world.folders, ...pages.filter((other) => other !== page).map((other) => other.id)]
  const parentId = agent.random.pick(targets)
  const write = page.parents.begin(agent.name, parentId)
  const answer = await agent.ask('move_page', { pageId: page.id, parentId })
  settle(write, answer)
  if (answer?.outcome === 'refused') agent.run.monitor.count('agent page moves refused')
}

async function rename(agent: Agent): Promise<void> {
  const pages = treePages(agent)
  if (pages.length === 0) return
  const page = agent.random.pick(pages)
  const title = `Page ${agent.mark('title', 'new title').text}`
  const write = page.titles.begin(agent.name, title)
  settle(write, await agent.ask('update_page', { pageId: page.id, title }))
}

/** A page with a page below goes to the trash, and often comes back together with it. */
async function trash(agent: Agent): Promise<void> {
  const page = await makePage(agent, agent.random.pick(agent.run.world.folders), true)
  if (!page) return
  const child = await makePage(agent, page.id, true)
  const remove = page.deleted.begin(agent.name, true)
  settle(remove, await agent.ask('delete_page', { pageId: page.id }))
  if (remove.state !== 'acked') return
  if (child) {
    const listed = await agent.mcp.read('search', { query: child.titles.list[0]!.value, titlesOnly: true, limit: 50 })
    if (listed.text.includes(child.id))
      agent.run.records.violation('page in the trash found by search', `${child.id} below ${page.id}`)
  }
  if (agent.random.next() < 0.5) return
  settle(page.deleted.begin(agent.name, false), await agent.ask('restore_page', { pageId: page.id }))
}

// Comments -----------------------------------------------------------------------------------------------------------

const mention = (person: { id: string; name: string }) => `@[${person.name}](user:${person.id})`

async function comment(agent: Agent): Promise<void> {
  const { world, records, ledger, monitor } = agent.run
  const pageId = agent.page()
  const mark = agent.mark(`comment:${pageId}`, 'comment')
  const people = agent.random.next() < 0.5 ? [agent.random.pick([world.people.tabs, world.people.writer])] : []
  const body = `Please look at this ${mark.text} ${people.map(mention).join(' ')}`.trim()
  const where = agent.random.pick([
    {},
    { blockId: SHARED_BLOCK },
    { blockId: `fixed-${agent.random.int(12)}`, quote: 'that nobody changes' },
  ])
  const answer = await agent.ask('add_comment', { pageId, body, ...where })
  let threadId = answer?.outcome === 'ok' ? UUID.exec(answer.text)?.[0] : undefined
  if (answer?.outcome === 'refused') {
    records.violation(
      'comment refused',
      `${agent.name} on ${pageId} ${JSON.stringify(where)}: ${answer.text.slice(0, 200)}`,
    )
  } else if (!threadId) {
    const listed = await agent.mcp.read('list_comments', { pageId, includeResolved: true })
    const thread = listed.text.split('\n\n').filter((text) => text.includes(mark.text))
    if (thread.length > 1) records.violation('comment added twice', mark.text)
    threadId = UUID.exec(thread[0] ?? '')?.[0]
    monitor.count(`agent comments without answer, ${threadId ? 'added' : 'not added'}`)
  }
  if (!threadId) {
    mark.state = 'refused'
    return
  }
  ledger.confirm(mark)
  records.comments.push({
    mark: mark.text,
    pageId,
    threadId,
    byUserId: agent.account.userId,
    agent: true,
    isReply: false,
    mentions: people.map((person) => person.id).filter((id) => id !== agent.account.userId),
    at: mark.at,
  })
}

async function replyOrResolve(agent: Agent): Promise<void> {
  const { records, ledger } = agent.run
  const threads = records.comments.filter((entry) => !entry.isReply)
  if (threads.length === 0) return
  const thread = agent.random.pick(threads)
  if (agent.random.next() < 0.4) {
    const resolved = agent.random.next() < 0.7
    const write = records.writes(records.resolved, thread.threadId, false).begin(agent.name, resolved)
    settle(write, await agent.ask('resolve_comment', { threadId: thread.threadId, resolved }))
    return
  }
  const mark = agent.mark(`comment:${thread.pageId}`, 'reply')
  const answer = await agent.ask('reply_comment', { threadId: thread.threadId, body: `Done, see ${mark.text}.` })
  if (answer?.outcome !== 'ok') {
    // Not repeated. The check at the end accepts it once or not at all.
    mark.state = answer?.outcome === 'refused' ? 'refused' : 'unknown'
    return
  }
  ledger.confirm(mark)
  records.comments.push({
    ...thread,
    mark: mark.text,
    byUserId: agent.account.userId,
    agent: true,
    isReply: true,
    mentions: [],
    at: mark.at,
  })
}

// Everything else ----------------------------------------------------------------------------------------------------

/** What an agent has written must be found at once: its answer comes after the text is stored. */
async function search(agent: Agent): Promise<void> {
  const { world, records, monitor } = agent.run
  const pages = AGENT_PAGES.map((name) => world.pages[name])
  const candidates = pages
    .flatMap((pageId) => mustBeThere(agent.run, pageId, Date.now()))
    .filter((mark) => mark.channel === 'agent')
  if (candidates.length === 0) return
  const mark = agent.random.next() < 0.5 ? candidates.at(-1)! : agent.random.pick(candidates)
  const answer = await agent.mcp.read('search', { query: mark.text, limit: 20 })
  const pageIds = answer.text.split('\n').flatMap((line) => (line.startsWith('- ') ? (UUID.exec(line) ?? []) : []))
  const rank = pageIds.indexOf(mark.pageId)
  if (rank === -1 && mark.removals.length === 0)
    records.violation(
      'text not found by search',
      `${mark.text} (${mark.note}) of ${mark.pageId}: ${answer.text.slice(0, 200)}`,
    )
  monitor.count(rank === 0 ? 'search: page was the first result' : 'search: page was a later result')
}

/** Own row: nobody else writes. Shared row: the last writer wins, and tags of others must survive. */
async function properties(agent: Agent): Promise<void> {
  const { records, world } = agent.run
  const own = world.rows.own.get(agent.name)!
  const shared = world.rows.contested
  const number = agent.random.int(100_000)
  const tag = agent.random.pick(TAGS_OF.agent(agent.index))
  const add = agent.random.next() < 0.6
  const writes = (rowId: string, name: string, value: unknown) =>
    records.writes(records.properties, `${rowId}/${name}`, emptyValue(name)).begin(agent.name, value)
  const kind = agent.random.weighted({ own: 3, shared: 3, tags: 4, assign: 1 })
  if (kind === 'own') {
    const text = `Remark ${number}`
    const open = [writes(own, 'Notes', text), writes(own, 'Estimate', number), writes(own, 'Priority', 'High')]
    const answer = await agent.ask('update_properties', {
      pageId: own,
      set: { Notes: text, Estimate: number, Priority: 'High' },
    })
    for (const write of open) settle(write, answer)
  } else if (kind === 'shared') {
    const write = writes(shared, 'Estimate', number)
    settle(write, await agent.ask('update_properties', { pageId: shared, set: { Estimate: number } }))
  } else if (kind === 'tags') {
    const write = writes(shared, `Tags/${tag}`, add)
    settle(write, await agent.ask('update_properties', { pageId: shared, [add ? 'add' : 'remove']: { Tags: [tag] } }))
  } else if (!records.assignments.some((entry) => entry.rowId === own)) {
    const person = world.people.reader
    const answer = await agent.ask('update_properties', { pageId: own, add: { Owner: [person.id] } })
    if (answer?.outcome === 'ok') records.assignments.push({ rowId: own, personId: person.id, at: Date.now() })
  }
  if (agent.random.next() < 0.3)
    await agent.mcp.read('query_database', {
      databaseId: world.database.id,
      where: [{ field: 'Estimate', operator: 'is_not_empty' }],
      sorts: [{ field: 'Estimate', direction: 'desc' }],
    })
}

/** Old versions must open while the page changes, and hold no damaged content. */
async function versions(agent: Agent): Promise<void> {
  const { records, monitor, ledger } = agent.run
  const pageId = agent.page()
  const list = await agent.mcp.read('list_versions', { pageId, limit: 20 })
  const ids = list.text.split('\n').flatMap((line) => (line.startsWith('- ') ? (UUID.exec(line) ?? []) : []))
  if (ids.length === 0) return
  const versionId = agent.random.pick(ids)
  const answer = await agent.mcp.read('get_version', { versionId, maxChars: 200_000 })
  if (answer.outcome !== 'ok') {
    records.violation('version does not open', `${versionId} of ${pageId}: ${answer.text.slice(0, 200)}`)
    return
  }
  monitor.count('agent versions opened')
  const blocks = parseBlocks(answer.text)
  for (const block of blocks) {
    const doubled = marksIn(block.markdown).filter((mark, index, all) => all.indexOf(mark) !== index)
    const strange = marksIn(block.markdown).filter((mark) => !ledger.get(mark))
    if (doubled.length + strange.length > 0)
      records.violation('damaged text in a version', `${versionId} ${block.id}: ${block.markdown.slice(0, 200)}`)
  }
}

async function file(agent: Agent): Promise<void> {
  const { records } = agent.run
  const pageId = agent.page()
  const text = Array.from({ length: 200 }, () => agent.random.int(1_000_000)).join('\n')
  const name = `numbers-${agent.index}-${agent.random.int(1_000_000)}.txt`
  const contentBase64 = Buffer.from(text).toString('base64')
  const answer = await agent.ask('upload_file', { pageId, name, contentBase64, mime: 'text/plain' })
  if (answer?.outcome !== 'ok') return
  const id = /tp-file:([0-9a-f-]{36})/.exec(answer.text)?.[1]
  if (!id) {
    records.violation('upload without an id', answer.text.slice(0, 200))
    return
  }
  records.files.push({ id, name, pageId, by: agent.name, sha256: createHash('sha256').update(text).digest('hex') })
  const read = await agent.mcp.read('get_file', { fileId: id })
  // While the storage restarts, the file cannot be read. The check at the end reads every file again.
  if (read.outcome === 'ok' && !read.text.includes(text))
    records.violation('file reads back differently', `${id} by ${agent.name}`)
}

export const WIKI_STEPS: Record<string, Step> = {
  createPage: { weight: 4, run: createPage },
  movePage: { weight: 6, run: movePage },
  rename: { weight: 3, run: rename },
  trash: { weight: 2, run: trash },
  comment: { weight: 4, run: comment },
  replyOrResolve: { weight: 4, run: replyOrResolve },
  search: { weight: 4, run: search },
  properties: { weight: 8, run: properties },
  versions: { weight: 2, run: versions },
  file: { weight: 1, run: file },
}
