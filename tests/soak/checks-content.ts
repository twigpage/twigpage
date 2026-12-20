import type { PageContent, PageVersion, SearchResult } from '@twigpage/schema/api'
import { type SeenBlock, Tab } from './browser.ts'
import { command } from './commands.ts'
import { config } from './config.ts'
import { type Mark, marksIn, TYPED_UNTIL_KILL } from './ledger.ts'
import { parseBlocks } from './mcp.ts'
import type { PersonKey } from './people.ts'
import type { Results } from './results.ts'
import type { Actor, Run } from './rules.ts'
import { countOf, sleep, until } from './util.ts'
import { TYPIST_KEYS, TYPISTS, WORK_PAGES, type WorkPage } from './world.ts'

/** Checks of the page content: nothing lost, nothing doubled, nothing damaged, the same everywhere. */

interface JsonBlock {
  id: string
  type: string
  props: Record<string, unknown>
  content?: unknown
  children: JsonBlock[]
}

/** Text of inline content, table cells included. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(textOf).join('')
  if (!content || typeof content !== 'object') return ''
  const part = content as { type?: string; text?: string; content?: unknown; rows?: { cells: unknown[] }[] }
  if (part.type === 'tableContent') return part.rows!.flatMap((row) => row.cells.map(textOf)).join('|')
  return part.text ?? textOf(part.content)
}

/** All blocks in document order. */
const flat = (blocks: JsonBlock[]): JsonBlock[] => blocks.flatMap((block) => [block, ...flat(block.children)])
const seen = (block: JsonBlock): SeenBlock => ({ id: block.id, type: block.type, text: textOf(block.content) })

/** How people and programs see a page at the end. */
export interface FinalPage {
  name: WorkPage
  id: string
  blocks: JsonBlock[]
  text: string
}

/** Content of a page as programs get it. */
export async function readPage(run: Run, id: string): Promise<{ blocks: JsonBlock[]; text: string }> {
  const content = await run.world.people.admin.api.ok<PageContent>('GET', `/pages/${id}/content?format=json`)
  const blocks = flat(content.json as JsonBlock[])
  return { blocks, text: blocks.map((block) => seen(block).text).join('\n') }
}

export function finalPages(run: Run): Promise<FinalPage[]> {
  return Promise.all(
    WORK_PAGES.map(async (name) => {
      const id = run.world.pages[name]
      return { name, id, ...(await readPage(run, id)) }
    }),
  )
}

/** A browser may have typed into a block that the restore removed at the same moment. */
const RESTORE_MARGIN_MS = 2000

/** Typing one word takes less than this. */
const CUT_WORD_MS = 2000

/** How often a mark may be on its page at the end: at least, at most. */
export function expected(run: Run, mark: Mark): [number, number] {
  const restore = mark.pageId === run.world.pages.restored ? run.restore : null
  // The restore decides about everything older; `checkRestore` looks at it.
  if (restore && mark.at < restore.endedAt! + RESTORE_MARGIN_MS) return [0, 1]
  if (mark.state === 'refused') return [0, 0]
  if (mark.state !== 'confirmed') return [0, 1]
  if (mark.removals.some((removal) => removal.state === 'confirmed')) return [0, 0]
  return mark.removals.length > 0 ? [0, 1] : [1, 1]
}

const describe = (run: Run, mark: Mark) => {
  const kill = run.down
  const times = mark.confirmedAt
    ? `confirmed after ${mark.confirmedAt - mark.at} ms${kill && mark.confirmedAt < kill.from ? `, ${kill.from - mark.confirmedAt} ms before the kill` : ''}`
    : mark.state
  return `${mark.text} by ${mark.by} (${mark.note || mark.channel}), ${times}`
}

export function checkMarks(run: Run, results: Results, pages: FinalPage[]): void {
  const { ledger } = run
  const lost: string[] = []
  const lies: string[] = []
  const doubled: string[] = []
  const back: string[] = []
  const strange: string[] = []
  let compared = 0
  for (const page of pages) {
    const { counts, strangers } = ledger.occurrences(page.text)
    strange.push(...strangers.map((mark) => `${mark} on ${page.name} was written by nobody`))
    for (const [text] of counts) {
      const mark = ledger.get(text)
      if (mark && mark.pageId !== page.id) strange.push(`${text} belongs to another page than ${page.name}`)
    }
    const torn = page.text.replace(/Q[a-z]\d{5}z/g, '').match(/Q[a-z]\d+/g) ?? []
    // Two people were stopped in the middle of a word, by the kill and by the withdrawal of access. The first letters
    // may have been stored before. And the version that came back was saved while people typed: it has the letters of
    // that moment. Each of these words excuses one piece.
    const stoppedAt = run.withdrawal?.answeredAt ?? null
    const savedAt = page.id === run.world.pages.restored ? (run.restore?.savedAt ?? null) : null
    const cut = [...ledger.marks.values()].filter(
      (mark) =>
        mark.pageId === page.id &&
        ((mark.state === 'unknown' &&
          (mark.note === TYPED_UNTIL_KILL ||
            (mark.by === 'leaver' && stoppedAt !== null && mark.at > stoppedAt - CUT_WORD_MS))) ||
          (mark.channel === 'browser' && savedAt !== null && mark.at < savedAt && mark.at > savedAt - CUT_WORD_MS)),
    )
    for (const part of torn) {
      const at = cut.findIndex((mark) => mark.text.startsWith(part) && !counts.has(mark.text))
      if (at === -1) strange.push(`a torn piece "${part}" on ${page.name}`)
      else cut.splice(at, 1)
    }
    for (const mark of ledger.marks.values()) {
      if (mark.pageId !== page.id) continue
      compared++
      const count = counts.get(mark.text) ?? 0
      const [least, most] = expected(run, mark)
      if (count > 1) doubled.push(`${count} times on ${page.name}: ${describe(run, mark)}`)
      else if (count > most) back.push(`${page.name}: ${describe(run, mark)}`)
      else if (count < least) (mark.channel === 'browser' ? lies : lost).push(`${page.name}: ${describe(run, mark)}`)
    }
  }
  const of = `of ${compared} written texts`
  results.add('acknowledged changes of agents and programs are there', `${lost.length} missing ${of}`, lost)
  results.add('"Saved" was never a lie', `${lies.length} texts shown as saved are missing ${of}`, lies)
  results.add('nothing is there twice', `${doubled.length} doubled ${of}`, doubled)
  results.add('removed and refused texts stay away', `${back.length} came back ${of}`, back)
  results.add('no torn or foreign texts', `${strange.length} found on ${pages.length} pages`, strange)
}

export function checkBlocks(run: Run, results: Results, pages: FinalPage[]): void {
  const { world, records } = run
  const ids: string[] = []
  const fixed: string[] = []
  const values: string[] = []
  let blocks = 0
  for (const page of pages) {
    blocks += page.blocks.length
    const known = new Set<string>()
    for (const block of page.blocks) {
      if (known.has(block.id)) ids.push(`${block.id} twice on ${page.name}`)
      known.add(block.id)
    }
    for (const [key, entry] of world.fixed) {
      if (entry.pageId !== page.id) continue
      const block = page.blocks.find((other) => other.id === key.split('/')[1])
      if (!block || seen(block).text !== entry.text)
        fixed.push(`${page.name} ${key.split('/')[1]}: ${block ? seen(block).text : 'gone'}`)
    }
    // The restore turned check boxes and letters of this page back.
    if (page.id === world.pages.restored && run.restore) continue
    for (const block of page.blocks) {
      const writes = records.checks.get(`${page.id}/${block.id}`)
      // An agent may have written something else into the block since.
      if (!writes || block.type !== 'checkListItem') continue
      const possible = writes.possible()
      if (!possible.includes(block.props['checked'] as boolean))
        values.push(
          `check box ${block.id} on ${page.name} is ${block.props['checked']}, set last to ${possible.join(' or ')}`,
        )
    }
    for (const key of TYPIST_KEYS) {
      const letter = TYPISTS[key]
      const typed = records.letters.get(`${page.id}/${letter}`) ?? 0
      const found = countOf(page.text, letter)
      if (found !== typed)
        values.push(`${key} typed ${typed} letters into the shared paragraph of ${page.name}, ${found} are there`)
    }
  }
  results.add('block ids are unique', `${blocks} blocks`, ids)
  results.add('untouched blocks are unchanged', `${world.fixed.size} blocks`, fixed)
  results.add(
    'check boxes and the shared paragraph',
    `${records.checks.size} check boxes, ${records.letters.size} letters counted`,
    values,
  )
}

/** Blocks only agents have touched must still have the checksum the server gave for them. */
export async function checkAgentBlocks(run: Run, results: Results, pages: FinalPage[]): Promise<void> {
  const problems: string[] = []
  let compared = 0
  for (const page of pages) {
    const content = await run.world.people.admin.api.ok<PageContent>(
      'GET',
      `/pages/${page.id}/content?format=annotated`,
    )
    for (const block of parseBlocks(content.markdown!)) {
      const record = run.records.agentBlocks.get(block.id)
      if (!record || record.kind === 'mixed') continue
      const marks = marksIn(block.markdown).map((mark) => run.ledger.get(mark))
      if (marks.length === 0 || marks.some((mark) => mark?.channel !== 'agent')) continue
      if (run.records.checks.get(`${page.id}/${block.id}`)?.list.some((write) => write.state === 'unknown')) continue
      compared++
      if (!record.checksums.includes(block.checksum))
        problems.push(`${page.name} ${block.id} (${record.kind}): ${block.markdown.slice(0, 160)}`)
    }
  }
  results.add('blocks of agents are undamaged', `${compared} blocks have a checksum the server gave for them`, problems)
}

// The same everywhere ------------------------------------------------------------------------------------------------

const squeeze = (text: string) => text.replace(/[\s⁠​﻿]+/g, '')

/** Differences between a screen and the content the server gives. Types whose text the browser draws itself are skipped. */
function differences(screen: SeenBlock[], page: FinalPage): string[] {
  const problems: string[] = []
  const stored = page.blocks.map(seen)
  const order = (blocks: SeenBlock[]) => blocks.map((block) => `${block.id}:${block.type}`)
  const [a, b] = [order(screen), order(stored)]
  const at = b.findIndex((entry, index) => entry !== a[index])
  if (a.length !== b.length || at !== -1)
    problems.push(
      `${a.length} blocks on the screen, ${b.length} stored; first difference at ${at}: ${a[at]} / ${b[at]}`,
    )
  const texts = new Map(screen.map((block) => [block.id, block.text]))
  for (const block of stored) {
    const text = texts.get(block.id)
    if (text !== undefined && squeeze(text) !== squeeze(block.text))
      problems.push(
        `${block.id} (${block.type}): "${text.slice(-80)}" on the screen, "${block.text.slice(-80)}" stored`,
      )
  }
  return problems
}

async function same(tab: Tab, page: FinalPage): Promise<string[]> {
  const end = Date.now() + 15_000
  for (;;) {
    const problems = differences(await tab.blocks(), page)
    if (problems.length === 0 || Date.now() > end) return problems
    await sleep(500)
  }
}

export async function checkScreens(run: Run, results: Results, pages: FinalPage[], actors: Actor[]): Promise<void> {
  const byId = new Map(pages.map((page) => [page.id, page]))
  const open: string[] = []
  let compared = 0
  for (const actor of actors)
    for (const { tab, pageId } of actor.openTabs()) {
      const page = byId.get(pageId)!
      compared++
      open.push(...(await same(tab, page)).map((problem) => `${actor.name} on ${page.name}: ${problem}`))
      if (actor.name === 'reader') continue
      const state = await tab.state()
      if (state !== 'saved') open.push(`${actor.name} on ${page.name}: label "${state}"`)
    }
  results.add('open browsers show what is stored', `${compared} tabs`, open)

  const { monitor, ledger, world } = run
  const fresh: string[] = []
  for (const page of pages) {
    const tab = await Tab.open(world.people.writer.context, { monitor, ledger, url: config.url, who: 'fresh browser' })
    await tab.goto(page.id)
    fresh.push(...(await same(tab, page)).map((problem) => `${page.name}: ${problem}`))
    await tab.page.close()
  }
  results.add('a fresh browser shows what is stored', `${pages.length} pages`, fresh)
}

/** The text for the search is written together with the document, so it also shows what the database holds. */
export async function checkSearch(run: Run, results: Results, pages: FinalPage[]): Promise<void> {
  const sql = config.commands.sql
  const problems: string[] = []
  if (sql) {
    const wrong = async () => {
      const found: string[] = []
      for (const page of pages) {
        const text = await command(sql, `select search_text from page_docs where page_id = '${page.id}'`)
        const [stored, live] = [marksIn(text).sort(), marksIn(page.text).sort()]
        const missing = live.filter((mark) => !stored.includes(mark))
        const extra = stored.filter((mark) => !live.includes(mark))
        if (missing.length + extra.length > 0 || stored.length !== live.length)
          found.push(
            `${page.name}: missing ${missing.slice(0, 5).join(' ') || 'none'}, too many ${extra.slice(0, 5).join(' ') || 'none'}`,
          )
      }
      return found
    }
    // Live documents are written at the latest ten seconds after a change.
    await until(async () => (await wrong()).length === 0, 20_000, 'the search text', 2000).catch(() => {})
    problems.push(...(await wrong()))
  }
  let asked = 0
  for (const page of pages) {
    const marks = marksIn(page.text)
    const step = Math.max(1, Math.floor(marks.length / 10))
    for (let at = 0; at < marks.length; at += step) {
      asked++
      const answer = await run.world.people.admin.api.ok<SearchResult>('GET', `/search?q=${marks[at]}&limit=20`)
      if (!answer.hits.some((hit) => hit.page.id === page.id))
        problems.push(`search for ${marks[at]} does not find ${page.name}`)
    }
  }
  results.add(
    'the search knows the current text',
    `${sql ? `stored text of ${pages.length} pages, ` : ''}${asked} searches`,
    problems,
  )
}

// Versions -----------------------------------------------------------------------------------------------------------

interface Opened {
  version: PageVersion
  text: string
}

async function openVersions(run: Run, page: FinalPage, problems: string[]): Promise<Opened[]> {
  const api = run.world.people.admin.api
  const opened: Opened[] = []
  let cursor = ''
  do {
    const list = await api.ok<{ items: PageVersion[]; nextCursor: string | null }>(
      'GET',
      `/pages/${page.id}/versions?limit=100${cursor && `&cursor=${encodeURIComponent(cursor)}`}`,
    )
    for (const version of list.items) {
      const content = await api.send<PageContent>('GET', `/versions/${version.id}/content?format=json`)
      if (content.status !== 200) {
        problems.push(`${page.name}: version ${version.id} does not open (${content.status})`)
        continue
      }
      const blocks = flat(content.body.json as JsonBlock[])
      const text = blocks.map((block) => seen(block).text).join('\n')
      if (new Set(blocks.map((block) => block.id)).size !== blocks.length)
        problems.push(`${page.name}: block ids twice in ${version.id}`)
      for (const [mark, count] of run.ledger.occurrences(text).counts)
        if (count > 1 || !run.ledger.get(mark))
          problems.push(`${page.name}: ${mark} ${count} times in version ${version.id}`)
      opened.push({ version, text })
    }
    cursor = list.nextCursor ?? ''
  } while (cursor)
  return opened
}

/** Everybody who wrote must be an author of some version, and nobody else. Waits for the version after the last change. */
async function checkAuthors(run: Run, page: FinalPage, problems: string[]): Promise<void> {
  const { people, agents } = run.world
  const key = (userId: string, agent: boolean) => `${userId}/${agent ? 'agent' : 'person'}`
  const names = new Map<string, string>()
  for (const person of Object.values(people)) names.set(key(person.id, false), person.name)
  for (const agent of agents) names.set(key(agent.userId, true), agent.name)
  const wrote = new Set<string>()
  // Also those whose change was never confirmed, or is no text: it may be stored all the same.
  const mayBe = new Set<string>()
  for (const mark of run.ledger.marks.values()) {
    if (mark.pageId !== page.id || mark.state === 'refused' || mark.channel === 'rest') continue
    const agent = agents.find((entry) => entry.name === mark.by)
    const author = agent ? key(agent.userId, true) : key(people[mark.by as keyof typeof people].id, false)
    mayBe.add(author)
    if (mark.state === 'confirmed') wrote.add(author)
  }
  for (const agent of agents)
    if (run.records.editors.has(`${page.id}/${agent.name}`)) mayBe.add(key(agent.userId, true))
  for (const [place, writes] of run.records.checks)
    if (place.startsWith(page.id))
      for (const write of writes.list) if (write.by in people) mayBe.add(key(people[write.by as PersonKey].id, false))
  for (const who of TYPIST_KEYS)
    if (run.records.letters.has(`${page.id}/${TYPISTS[who]}`)) mayBe.add(key(people[who].id, false))
  const authors = async () => {
    const list = await people.admin.api.ok<{ items: PageVersion[] }>('GET', `/pages/${page.id}/versions?limit=100`)
    return new Set(
      list.items.flatMap((version) => version.authors.map((author) => key(author.user?.id ?? '', author.agent))),
    )
  }
  const missing = (found: Set<string>) => [...wrote].filter((author) => !found.has(author))
  await until(async () => missing(await authors()).length === 0, 120_000, 'the last version', 5000).catch(() => {})
  const found = await authors()
  problems.push(
    ...missing(found).map((author) => `${page.name}: ${names.get(author)} wrote, but is no author of a version`),
  )
  // Comments on a passage put a marker into the page, and the restore is a change by the administrator.
  const allowed = new Set([...mayBe, key(people.admin.id, false)])
  for (const comment of run.records.comments)
    if (comment.pageId === page.id) allowed.add(key(comment.byUserId, comment.agent))
  for (const author of found)
    if (!allowed.has(author))
      problems.push(`${page.name}: ${names.get(author) ?? author} is an author, but wrote nothing that is known`)
}

export async function checkVersions(run: Run, results: Results, pages: FinalPage[]): Promise<void> {
  const problems: string[] = []
  const restored = pages.find((page) => page.name === 'restored')!
  let count = 0
  for (const page of pages) {
    await checkAuthors(run, page, problems)
    const opened = await openVersions(run, page, problems)
    count += opened.length
    if (opened.length === 0) problems.push(`${page.name}: no version at all`)
    if (page === restored && run.restore) checkRestore(run, results, page, opened)
  }
  results.add(
    'versions exist, open, and name their authors',
    `${count} versions of ${pages.length} pages opened`,
    problems,
  )
}

/** What was there before the restore is in the version made for it; what the restored version had is back. */
function checkRestore(run: Run, results: Results, page: FinalPage, opened: Opened[]): void {
  const restore = run.restore!
  const problems: string[] = []
  const before = opened.find(({ version }) => version.kind === 'before_restore')
  const named = opened.find(({ version }) => version.id === restore.versionId)
  if (!before || !named)
    problems.push(`versions missing: ${before ? '' : 'before the restore'} ${named ? '' : 'the restored one'}`)
  let compared = 0
  for (const mark of run.ledger.marks.values()) {
    if (mark.pageId !== page.id) continue
    const standing = mark.state === 'confirmed' && mark.confirmedAt! < restore.startedAt && mark.removals.length === 0
    if (before && standing) {
      compared++
      if (!before.text.includes(mark.text))
        problems.push(`not in the version before the restore: ${describe(run, mark)}`)
    }
    const removedSince = mark.removals.some((removal) => removal.at >= restore.startedAt)
    if (named?.text.includes(mark.text) && !removedSince && !page.text.includes(mark.text))
      problems.push(`in the restored version, but not on the page: ${describe(run, mark)}`)
  }
  // Also what nobody was told to be saved yet. Letters that arrived after the restore are in a version of their own.
  for (const mark of run.records.restoredAway)
    if (!page.text.includes(mark.text) && !opened.some(({ text }) => text.includes(mark.text)))
      problems.push(`typed before the restore, and neither on the page nor in a version: ${describe(run, mark)}`)
  results.add(
    'the restore lost nothing',
    `${compared} confirmed texts and ${run.records.restoredAway.length} others are in a version`,
    problems,
  )
}
