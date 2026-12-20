import type { CommentThread } from '@twigpage/schema/api'
import { MOD, type SeenBlock, Tab } from './browser.ts'
import { config } from './config.ts'
import { NoAnswer } from './http.ts'
import { type Mark, marksIn } from './ledger.ts'
import { end } from './records.ts'
import { mustBeThere, type Run } from './rules.ts'
import { countOf, errorText, Random, sleep, until } from './util.ts'
import {
  ownBlock,
  type Person,
  SHARED_BLOCK,
  TABLE_BLOCK,
  TABLE_COLUMNS,
  TYPISTS,
  type TypistKey,
  tableRowOf,
  todoBlock,
  WORK_PAGES,
  type WorkPage,
} from './world.ts'

/** A part of a mark at the end of a text: a person is in the middle of it, or an undo took only some of it. */
const TORN = /Q[a-z]?\d{0,5}$/
/** The editor joins key presses into one undo step when less than 500 ms lie between them. */
const UNDO_STEP_MS = 700
const KEY_DELAY_MS = 30

/** One person who types in one or more tabs. Only this person writes into her own blocks, besides agents. */
export class Typist {
  readonly run: Run
  readonly key: TypistKey
  readonly person: Person
  readonly random: Random
  tab!: Tab
  where!: WorkPage
  /** Paragraphs made with Enter, per page. They may have been joined with others since. */
  readonly #lines = new Map<string, string[]>()

  constructor(run: Run, key: TypistKey) {
    this.run = run
    this.key = key
    this.person = run.world.people[key]
    this.random = new Random(run.seed, key)
  }

  async openTab(cuttable = false): Promise<Tab> {
    const { monitor, ledger } = this.run
    return Tab.open(this.person.context, { monitor, ledger, url: config.url, who: this.key, cuttable })
  }

  async goto(where: WorkPage): Promise<void> {
    this.where = where
    await this.tab.goto(this.pageId)
  }

  get pageId(): string {
    return this.run.world.pages[this.where]
  }
  get own(): string {
    return ownBlock(this.key)
  }

  mark(note: string): Mark {
    return this.run.ledger.create(this.key, 'browser', this.pageId, note)
  }

  /** One action a person could do. Those that find no place for it do nothing. */
  async act(weights: Partial<Record<ActionName, number>>): Promise<void> {
    const name = this.random.weighted(weights as Record<ActionName, number>)
    this.run.records.event(this.key, `begins ${name}`, this.where)
    await ACTIONS[name](this)
    this.run.records.event(this.key, `did ${name}`, await this.ownText())
    this.run.monitor.count(`person action ${name}`)
    await this.tab.collect()
  }

  /** Types at the caret and makes sure that it arrived in one piece on the own screen. */
  async typed(mark: Mark, before = ' '): Promise<boolean> {
    await this.tab.page.keyboard.type(`${before}${mark.text}`, { delay: KEY_DELAY_MS })
    return this.expectOnScreen(mark)
  }

  async expectOnScreen(...marks: Mark[]): Promise<boolean> {
    await this.tab.expectSaved(...marks)
    const missing = await until(
      async () => {
        const text = await this.tab.text()
        return marks.every((mark) => text.includes(mark.text)) || (await this.#ended())
      },
      3000,
      'typed text',
      100,
    ).then(
      () => false,
      () => true,
    )
    if (!missing) return true
    const blocks = await this.tab.blocks()
    const lost = marks.filter((mark) => !blocks.some((block) => block.text.includes(mark.text)))
    // Two excuses: it was seen for a moment and removed by a restore of the whole page, or the person lost the access
    // to the page while typing, and the page takes no more keys (it stays open if there is text to copy).
    const { restore, withdrawal, world } = this.run
    const restored = this.pageId === world.pages.restored && restore !== null
    const withdrawn = this.key === 'leaver' && this.pageId === world.pages.guarded && withdrawal !== null
    for (const mark of lost) {
      this.tab.waiting.delete(mark.text)
      mark.state = 'unknown'
      const near = blocks
        .filter((block) => block.text.includes(mark.text.slice(0, 4)))
        .map((block) => `${block.id}: …${block.text.slice(-60)}`)
      if (restored) this.run.records.restoredAway.push(mark)
      if (!restored && !withdrawn)
        this.run.records.violation(
          'typed text not on the own screen',
          `${mark.text} (${mark.note}) of ${this.key} on ${this.where}; parts in ${near.join(' / ') || 'no block'}`,
        )
    }
    return false
  }

  /** The editor was closed by the app (access withdrawn, page gone). */
  async #ended(): Promise<boolean> {
    return (await this.tab.state()) === 'none'
  }

  /** Text of the own blocks as it is on the screen, for the event log. */
  async ownText(): Promise<Record<string, string>> {
    const mine = new Set([this.own, ...this.lines()])
    const blocks = (await this.tab.blocks()).filter((block) => mine.has(block.id))
    return Object.fromEntries(blocks.map((block) => [block.id, block.text.slice(-120)]))
  }

  lines(): string[] {
    let lines = this.#lines.get(this.pageId)
    if (!lines) {
      lines = []
      this.#lines.set(this.pageId, lines)
    }
    return lines
  }

  /** Own marks that are in one of the own blocks right now. */
  async ownMarks(): Promise<{ mark: Mark; block: SeenBlock }[]> {
    const mine = new Set([this.own, ...this.lines()])
    return (await this.tab.blocks())
      .filter((block) => mine.has(block.id))
      .flatMap((block) => marksIn(block.text).map((text) => ({ mark: this.run.ledger.get(text)!, block })))
      .filter(({ mark }) => mark?.by === this.key && mark.removals.length === 0)
  }

  /** After a reload or reconnect: what was confirmed is on the page, once. */
  async verify(occasion: string): Promise<void> {
    const expected = mustBeThere(this.run, this.pageId, Date.now())
    // Some blocks appear a moment after the page: React draws them later than the rest.
    let text = ''
    const wrong = () => expected.filter((mark) => mark.removals.length === 0 && countOf(text, mark.text) !== 1)
    await until(
      async () => {
        text = await this.tab.text()
        return wrong().length === 0
      },
      5000,
      'the whole page',
      250,
    ).catch(() => {})
    for (const mark of wrong()) {
      const count = countOf(text, mark.text)
      this.run.records.violation(
        count === 0 ? 'confirmed text missing in a browser' : 'text doubled in a browser',
        `${mark.text} by ${mark.by} (${mark.note}) ${count} times on ${this.where} of ${this.key} ${occasion}`,
      )
    }
  }

  async allSaved(ms: number, occasion: string): Promise<boolean> {
    await this.#forgetRestored()
    const saved = await this.tab.allSaved(ms)
    if (!saved) {
      const waiting = [...this.tab.waiting.keys(), ...this.tab.leaving.keys()].join(' ')
      this.run.records.violation(
        'not saved in time',
        `${this.key} on ${this.where} ${occasion}: label "${await this.tab.state()}", waiting: ${waiting || 'nothing'}`,
      )
    }
    return saved
  }

  /** What a restore took off the page is never "Saved" there. `checkRestore` looks for it in the versions. */
  async #forgetRestored(): Promise<void> {
    const { restore, world, records } = this.run
    if (!restore?.endedAt || this.tab.waiting.size === 0) return
    await this.tab.collect()
    const text = await this.tab.text()
    for (const mark of [...this.tab.waiting.values()]) {
      if (mark.pageId !== world.pages.restored || mark.at > restore.endedAt || text.includes(mark.text)) continue
      this.tab.waiting.delete(mark.text)
      mark.state = 'unknown'
      records.restoredAway.push(mark)
    }
  }
}

type Action = (who: Typist) => Promise<void>

const type: Action = async (who) => {
  if (await who.tab.caretAtEnd(who.own)) await who.typed(who.mark('typed'))
}

/** Enter at the end of a block, then text in the new one. */
const enter: Action = async (who) => {
  const from = who.random.pick([who.own, ...who.lines().slice(-1)])
  if (!(await who.tab.caretAtEnd(from))) return
  await who.tab.page.keyboard.press('Enter')
  const mark = who.mark('typed after Enter')
  await who.typed(mark, 'Line ')
  const block = await who.tab.blockWith(mark.text)
  if (block && block.id !== who.own && !who.lines().includes(block.id)) who.lines().push(block.id)
}

/** Backspace at the start of an own line: its text joins the block before. Only if that block is an own one, too. */
const join: Action = async (who) => {
  const blocks = await who.tab.blocks()
  const mine = new Set([who.own, ...who.lines()])
  const places = blocks.filter(
    (block, at) =>
      at > 0 && who.lines().includes(block.id) && block.text.startsWith('Line') && mine.has(blocks[at - 1]!.id),
  )
  if (places.length === 0) return
  const line = who.random.pick(places)
  if (!(await who.tab.caretBefore(line.id, 'Line'))) return
  await who.tab.page.keyboard.press('Backspace')
  who.run.monitor.count('person joined two blocks')
}

/** Enter in the middle of the text, and Backspace at once. */
const splitAndJoin: Action = async (who) => {
  const places = (await who.ownMarks()).filter(({ block }) => block.id === who.own)
  if (places.length < 2) return
  const { mark } = who.random.pick(places.slice(1))
  if (!(await who.tab.caretBefore(who.own, mark.text))) return
  await who.tab.page.keyboard.press('Enter')
  await sleep(who.random.int(400))
  await who.tab.page.keyboard.press('Backspace')
}

/** Takes back what was just typed. Half of the time it comes back with redo. */
const undo: Action = async (who) => {
  if (!(await who.tab.caretAtEnd(who.own))) return
  await sleep(UNDO_STEP_MS)
  // Only the own blocks: in those of others somebody may be in the middle of a mark. A restored version may have brought
  // a piece of an old one, which no undo takes away.
  const mine = new Set([who.own, ...who.lines()])
  const torn = (blocks: SeenBlock[]) =>
    blocks
      .filter(({ id }) => mine.has(id))
      .flatMap(({ id, text }) => {
        const piece = text.trimEnd().match(TORN)
        return piece ? [`${id} ${piece[0]}`] : []
      })
  const before = torn(await who.tab.blocks())
  const mark = who.mark('typed, undone')
  await who.tab.page.keyboard.type(` ${mark.text}`, { delay: KEY_DELAY_MS })
  await sleep(UNDO_STEP_MS)
  const left = async () => {
    const blocks = await who.tab.blocks()
    const pieces = torn(blocks)
    return blocks.some(({ text }) => text.includes(mark.text)) || pieces.some((piece) => !before.includes(piece))
  }
  let steps = 0
  while (steps < 4 && (await left())) {
    await who.tab.page.keyboard.press(`${MOD}+z`)
    steps++
    await sleep(150)
  }
  if (await left()) {
    mark.state = 'unknown'
    // A page whose access was withdrawn in this moment takes no more keys, also not those of undo.
    const { withdrawal, world } = who.run
    const withdrawn = who.key === 'leaver' && who.pageId === world.pages.guarded && withdrawal !== null
    if (!withdrawn)
      who.run.records.violation('undo leaves text', `${mark.text} of ${who.key} on ${who.where} after ${steps} steps`)
    return
  }
  if (who.random.next() < 0.5) {
    mark.state = 'refused'
    return
  }
  mark.note = 'typed, undone, redone'
  for (let step = 0; step < steps; step++) await who.tab.page.keyboard.press(`${MOD}+Shift+z`)
  await who.expectOnScreen(mark)
}

/** Makes an own word bold or italic. The word stays what it is. */
const format: Action = async (who) => {
  const places = await who.ownMarks()
  if (places.length === 0) return
  const { mark } = who.random.pick(places)
  if (!(await who.tab.select(mark.text))) return
  const bold = who.random.next() < 0.5
  await who.tab.page.keyboard.press(`${MOD}+${bold ? 'b' : 'i'}`)
  await who.tab.page.keyboard.press('ArrowRight')
}

const paste: Action = async (who) => {
  if (!(await who.tab.caretAtEnd(who.own))) return
  if (who.random.next() < 0.5) {
    const mark = who.mark('pasted as plain text')
    await who.tab.paste(` ${mark.text}`)
    await who.expectOnScreen(mark)
    return
  }
  const marks = [1, 2, 3].map(() => who.mark('pasted from a web page')) as [Mark, Mark, Mark]
  const html = `<p>Pasted <b>${marks[0].text}</b> here</p><ul><li>${marks[1].text}</li><li>${marks[2].text}</li></ul>`
  await who.tab.paste(marks.map((mark) => mark.text).join('\n'), html)
  await who.expectOnScreen(...marks)
}

const removeOwn: Action = async (who) => {
  const places = (await who.ownMarks()).filter(({ mark }) => mark.state === 'confirmed')
  if (places.length < 4) return
  const { mark } = who.random.pick(places)
  if (!(await who.tab.select(mark.text))) return
  const { settle } = who.run.ledger.removing(who.key, mark.text)
  await who.tab.page.keyboard.press('Backspace')
  await who.tab.expectGone(mark, { settle })
}

const toggle: Action = async (who) => {
  const blockId = todoBlock(who.key, 1 + who.random.int(2))
  const block = who.tab.page.locator(`[data-testid="editor-content"] .bn-block-outer[data-id="${blockId}"]`)
  const box = block.locator('input[type="checkbox"]')
  if ((await box.count()) === 0) return
  // The state in the document, not that of the input element: the browser ticks that one by itself.
  const ticked = async () => (await block.locator('[data-checked="true"]').count()) > 0
  const checked = !(await ticked())
  const { records } = who.run
  const entry = records.writes(records.checks, `${who.pageId}/${blockId}`, !checked).begin(who.key, checked)
  await box.click({ timeout: 5000 })
  const taken = await until(async () => (await ticked()) === checked, 3000, 'the check box', 50).catch(() => false)
  if (!taken)
    who.run.records.violation(
      'click on a check box without effect',
      `${blockId} of ${who.key} on ${who.where}, label ${await who.tab.state()}`,
    )
  // Nobody else changes it, so the last click counts. All tabs must show "Saved" before the end.
  end(entry, taken ? 'acked' : 'unknown')
}

const cell: Action = async (who) => {
  const column = 1 + who.random.int(TABLE_COLUMNS - 1)
  if (!(await who.tab.caretAtEnd(TABLE_BLOCK, tableRowOf(who.where, who.key) * TABLE_COLUMNS + column))) return
  await who.typed(who.mark('typed in a table cell'))
}

/** Everybody types at the end of the same paragraph, so words would mix. Letters can be counted. */
const shared: Action = async (who) => {
  if (!(await who.tab.caretAtEnd(SHARED_BLOCK))) return
  const letter = TYPISTS[who.key]
  await who.tab.page.keyboard.type(letter.repeat(3), { delay: KEY_DELAY_MS })
  const key = `${who.pageId}/${letter}`
  who.run.records.letters.set(key, (who.run.records.letters.get(key) ?? 0) + 3)
}

/** Comments on an own word. Same keys as for everybody who may comment; the toolbar has an entry for it as well. */
const commentInBrowser: Action = async (who) => {
  const { ledger, records, monitor } = who.run
  const places = (await who.ownMarks()).filter(({ mark }) => mark.state === 'confirmed')
  if (places.length === 0) return
  const target = who.random.pick(places).mark
  if (!(await who.tab.select(target.text))) return
  const { page } = who.tab
  const mark = ledger.create(who.key, 'browser', `comment:${who.pageId}`, 'comment in the browser')
  const from = Date.now()
  try {
    await page.keyboard.press(`${MOD}+Alt+KeyM`)
    await page.getByTestId('comment-composer-input').fill(`Look at ${mark.text}`, { timeout: 5000 })
    await page.getByTestId('comment-composer-submit').click({ timeout: 5000 })
    await page.getByTestId('comment-composer-input').waitFor({ state: 'detached', timeout: 10_000 })
  } catch (error) {
    mark.state = 'unknown'
    await page.keyboard.press('Escape')
    if (!monitor.faultDuring(from, Date.now(), who.key))
      records.violation(
        'comment in the browser not possible',
        `${who.key} on ${who.where}: ${errorText(error).slice(0, 300)}`,
      )
    return
  }
  const threads = await who.person.tokenApi
    .ok<CommentThread[]>('GET', `/pages/${who.pageId}/threads`)
    .catch((error) => {
      if (error instanceof NoAnswer) return []
      throw error
    })
  const thread = threads.find((entry) => entry.comments.some((comment) => comment.body?.includes(mark.text)))
  if (!thread) {
    mark.state = 'unknown'
    if (!monitor.faultDuring(from, Date.now(), who.key))
      records.violation('comment of a browser not stored', `${mark.text} of ${who.key} on ${who.where}`)
    return
  }
  ledger.confirm(mark)
  records.comments.push({
    mark: mark.text,
    pageId: who.pageId,
    threadId: thread.id,
    byUserId: who.person.id,
    agent: false,
    isReply: false,
    mentions: [],
    at: mark.at,
  })
}

const ACTIONS = {
  type,
  enter,
  join,
  splitAndJoin,
  undo,
  format,
  paste,
  removeOwn,
  toggle,
  cell,
  shared,
  commentInBrowser,
}
export type ActionName = keyof typeof ACTIONS

/** How people work on average. */
export const USUAL: Record<ActionName, number> = {
  type: 10,
  enter: 4,
  join: 3,
  splitAndJoin: 2,
  undo: 2,
  format: 3,
  paste: 2,
  removeOwn: 3,
  toggle: 2,
  cell: 3,
  shared: 3,
  commentInBrowser: 2,
}

export const pagesOf = (key: TypistKey, places: Record<WorkPage, readonly TypistKey[]>): WorkPage[] =>
  WORK_PAGES.filter((page) => places[page].includes(key))
