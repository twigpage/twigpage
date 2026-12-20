import type { SearchResult, TreeNode, Page as WikiPage } from '@twigpage/schema/api'
import { Tab } from './browser.ts'
import { config, short } from './config.ts'
import { type Method, NoAnswer } from './http.ts'
import { type Mark, TYPED_UNTIL_KILL } from './ledger.ts'
import { McpAgent } from './mcp.ts'
import { end } from './records.ts'
import type { Actor, Run } from './rules.ts'
import { pagesOf, Typist, USUAL } from './typist.ts'
import { errorText, Random, sleep, until } from './util.ts'
import { PLACES, property, SECRET_TITLE, todoBlock, type World } from './world.ts'

/** The people with their habits. What they type and how is in `typist.ts`. */

const PAUSE_MS = 600
/** Long enough for a restart of the app or the database, with the pauses the browser makes between attempts. */
const SAVE_MS = 120_000
/** Longer than the server waits before it writes a page to the database, so that some text is always on its way. */
const TYPING_BEFORE_KILL_MS = 3000

/** Goes from page to page, and edits a row of the database now and then. */
export class Writer extends Typist implements Actor {
  readonly name = 'writer'

  openTabs() {
    return [{ tab: this.tab, pageId: this.pageId }]
  }

  async work(): Promise<void> {
    this.tab = await this.openTab()
    const pages = pagesOf('writer', PLACES)
    for (let visit = 0; !this.run.stopping; visit++) {
      await this.goto(pages[visit % pages.length]!)
      const until = Date.now() + (short ? 6000 : 25_000)
      while (!this.run.stopping && Date.now() < until) {
        await this.act(USUAL)
        await sleep(this.random.around(PAUSE_MS))
      }
      await this.allSaved(SAVE_MS, 'before going to another page')
      if (!this.run.stopping && visit % 2 === 1) await this.#editRow()
    }
  }

  /** Types into a cell of the database table, as a person does: click, type, Enter. */
  async #editRow(): Promise<void> {
    const { world, records, monitor } = this.run
    const rowId = world.rows.own.get(this.person.name)
    if (!rowId) return
    const text = `Cell ${this.random.int(1_000_000)}`
    const page = await this.person.context.newPage()
    const from = Date.now()
    const write = records.writes(records.properties, `${rowId}/Notes`, null).begin(this.key, text)
    try {
      await page.goto(`${config.url}/p/${world.database.id}`, { timeout: 30_000 })
      const title = page.locator('.tp-cell-title-text', { hasText: `Row of ${this.person.name}` })
      const cell = page.getByTestId('row').filter({ has: title }).locator('[data-col="1"]')
      await cell.click({ timeout: 15_000 })
      const answered = page.waitForResponse(
        (response) => response.request().method() === 'PATCH' && response.url().endsWith(`/pages/${rowId}/properties`),
        { timeout: 15_000 },
      )
      await Promise.all([answered, page.keyboard.type(text, { delay: 20 }).then(() => page.keyboard.press('Enter'))])
      end(write, (await answered).ok() ? 'acked' : 'unknown')
      monitor.count('person edited a database cell')
    } catch (error) {
      end(write, 'unknown')
      if (!monitor.faultDuring(from, Date.now(), this.key)) {
        const shown = (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 500)
        records.violation('database cell not edited', `${errorText(error).slice(0, 300)} Page: ${shown}`)
      }
    } finally {
      await page.close()
    }
  }
}

/** Loses the network for a while and goes on typing. */
export class Commuter extends Typist implements Actor {
  readonly name = 'offline'
  #open = false

  openTabs() {
    return [{ tab: this.tab, pageId: this.pageId }]
  }

  async work(): Promise<void> {
    this.tab = await this.openTab(true)
    await this.goto('main')
    this.#open = true
    while (!this.run.stopping) {
      // The toolbar needs the server for comments, so there are none without a network.
      await this.act(this.tab.offline ? { ...USUAL, commentInBrowser: 0 } : USUAL)
      await sleep(this.random.around(PAUSE_MS))
    }
    await this.allSaved(SAVE_MS, 'at the end')
  }

  async loseNetwork(ms: number): Promise<void> {
    const { monitor, records, ledger } = this.run
    await until(() => this.#open, 60_000, 'the page to be open before the network goes')
    const fault = monitor.begin('offline', [this.key])
    await this.tab.cut()
    const cutAt = Date.now()
    await until(async () => (await this.tab.state()) === 'offline', 5000, 'the label "offline"').catch(async () => {
      records.violation('offline not shown', `label "${await this.tab.state()}" 5 s after the network was lost`)
    })
    await sleep(ms - (Date.now() - cutAt))
    const backAt = Date.now()
    await this.tab.reconnect()
    const typed = [...ledger.marks.values()].filter(
      (mark) => mark.by === this.key && mark.at > cutAt && mark.at < backAt && !mark.pageId.startsWith('comment'),
    )
    await until(async () => (await this.tab.state()) !== 'offline', 60_000, 'the connection to come back')
    fault.end = Date.now()
    // A message on its way when the network went may still be confirmed within the first second.
    for (const mark of typed)
      if (mark.confirmedAt !== null && mark.confirmedAt > cutAt + 1000 && mark.confirmedAt < backAt)
        records.violation('"Saved" shown without a network', `${mark.text} (${mark.note})`)
    monitor.note(
      `network of one person is back after ${Math.round((backAt - cutAt) / 1000)} s; typed ${typed.length} words without it`,
    )
  }
}

/** Reloads the page again and again. */
export class Reloader extends Typist implements Actor {
  readonly name = 'reloader'

  openTabs() {
    return [{ tab: this.tab, pageId: this.pageId }]
  }

  async work(): Promise<void> {
    this.tab = await this.openTab()
    const pages = pagesOf('reloader', PLACES)
    for (let visit = 0; !this.run.stopping; visit++) {
      await this.goto(pages[visit % pages.length]!)
      for (let reload = 0; reload < 4 && !this.run.stopping; reload++) {
        for (let action = 0; action < 5 && !this.run.stopping; action++) {
          await this.act(USUAL)
          await sleep(this.random.around(PAUSE_MS))
        }
        await this.allSaved(SAVE_MS, 'before a reload')
        // Her clock is wrong, so there has to be a comment of hers.
        if (visit === 0 && reload === 0) await this.act({ commentInBrowser: 1 })
        await this.tab.reload()
        await this.verify('after a reload')
      }
    }
  }
}

/** Has the page open twice and types here and there. */
export class TwoTabs extends Typist implements Actor {
  readonly name = 'tabs'
  #tabs: Tab[] = []

  openTabs() {
    return this.#tabs.map((tab) => ({ tab, pageId: this.pageId }))
  }

  async work(): Promise<void> {
    this.#tabs = [await this.openTab(), await this.openTab()]
    const pages = pagesOf('tabs', PLACES)
    for (let visit = 0; !this.run.stopping; visit++) {
      this.where = pages[visit % pages.length]!
      for (const tab of this.#tabs) await tab.goto(this.pageId)
      const until = Date.now() + (short ? 12_000 : 60_000)
      while (!this.run.stopping && Date.now() < until) {
        const [here, there] = this.random.next() < 0.5 ? this.#tabs : [...this.#tabs].reverse()
        this.tab = here!
        await here!.page.bringToFront()
        const from = Date.now()
        await this.act(USUAL)
        await this.#arrives(there!, from)
        await sleep(this.random.around(PAUSE_MS))
      }
      for (const tab of this.#tabs) {
        this.tab = tab
        await this.allSaved(SAVE_MS, 'before going to another page')
        // His clock is wrong, so there has to be a comment of his.
        if (visit === 0) await this.act({ commentInBrowser: 1 })
      }
    }
  }

  /** What was typed in one tab shows up in the other one. */
  async #arrives(tab: Tab, since: number): Promise<void> {
    const { ledger, monitor, records } = this.run
    const typed = [...ledger.marks.values()].filter(
      (mark) => mark.by === this.key && mark.at >= since && mark.pageId === this.pageId && mark.state !== 'refused',
    )
    if (typed.length === 0) return
    const missing = (text: string) => typed.filter((mark) => mark.state !== 'unknown' && !text.includes(mark.text))
    const seen = await until(async () => missing(await tab.text()).length === 0, 10_000, 'the other tab', 100).catch(
      () => false,
    )
    await tab.collect()
    if (!seen && !monitor.faultDuring(since, Date.now(), this.key))
      records.violation(
        'text does not reach the other tab',
        `${missing(await tab.text())
          .map((mark) => `${mark.text} (${mark.note})`)
          .join(' ')} on ${this.where}`,
      )
  }
}

/** Types without a break on the page she loses access to. */
export class Leaver extends Typist implements Actor {
  readonly name = 'leaver'
  #gone = false

  openTabs() {
    return this.#gone ? [] : [{ tab: this.tab, pageId: this.pageId }]
  }

  async work(): Promise<void> {
    const { run } = this
    this.tab = await this.openTab()
    await this.goto('guarded')
    while (!run.stopping && !this.#closed()) {
      await this.act({ type: 10, enter: 2, undo: 1 })
      await sleep(this.random.around(250))
    }
    if (!run.withdrawal) await this.allSaved(SAVE_MS, 'at the end')
    else await this.#afterwards()
  }

  #closed(): boolean {
    const answered = this.run.withdrawal?.answeredAt
    return answered != null && Date.now() > answered + 20_000
  }

  /** The withdrawal is answered: what she typed afterwards may not arrive, and the page is closed for her. */
  async #afterwards(): Promise<void> {
    const { run } = this
    this.#gone = true
    await until(() => run.withdrawal?.answeredAt ?? null, 60_000, 'the answer to the withdrawal')
    const { answeredAt, sentAt } = run.withdrawal!
    await this.tab.collect()
    const own = [...run.ledger.marks.values()].filter((mark) => mark.by === this.key)
    for (const mark of own) {
      if (mark.at > answeredAt!) {
        if (mark.state === 'confirmed')
          run.records.violation(
            '"Saved" shown after access was withdrawn',
            `${mark.text} typed ${mark.at - answeredAt!} ms later`,
          )
        mark.state = 'refused'
        mark.note = 'typed after access was withdrawn'
      } else if (mark.state === 'sending') mark.state = 'unknown'
    }
    const editable = this.tab.page.locator('[data-testid="editor-content"][contenteditable="true"]')
    if ((await editable.count()) > 0)
      run.records.violation('page still editable after access was withdrawn', `${Date.now() - answeredAt!} ms later`)
    const last = this.tab.states.filter(([at]) => at >= sentAt).map(([at, state]) => `${state} after ${at - sentAt} ms`)
    run.monitor.note(`person without access: label ${last.join(', ') || 'unchanged'}`)
    const answer = await this.person.tokenApi.send('GET', `/pages/${this.pageId}/content`)
    if (answer.status < 400)
      run.records.violation('page still readable after access was withdrawn', `status ${answer.status}`)
  }
}

/** Closes the tab in the moment it says "Saved". What was there must never be lost. */
export class Closer extends Typist implements Actor {
  readonly name = 'closer'
  #waiting = false
  #idle = true
  /** The tab that was typing when the app was killed. It must bring its text back. */
  #last: Tab | null = null

  openTabs() {
    return this.#last ? [{ tab: this.#last, pageId: this.pageId }] : []
  }

  async work(): Promise<void> {
    this.where = 'quiet'
    while (!this.run.stopping) {
      if (this.#waiting) {
        this.#idle = true
        await sleep(200)
        continue
      }
      this.#idle = false
      const tab = await this.openTab()
      await tab.goto(this.pageId)
      await this.#typeAndClose(tab, 'tab closed at "Saved"')
      await sleep(this.random.around(short ? 1500 : 5000))
    }
    this.#idle = true
    if (this.#last) {
      this.tab = this.#last
      await this.allSaved(SAVE_MS, 'at the end')
    }
  }

  async #typeAndClose(tab: Tab, note: string): Promise<Mark | null> {
    const mark = this.mark(note)
    if (!(await tab.caretAtEnd(this.own))) {
      mark.state = 'refused'
      await tab.page.close()
      return null
    }
    await tab.page.keyboard.type(` ${mark.text}`, { delay: 20 })
    await tab.expectSaved(mark)
    // Until the probe in the page has seen "Saved" and the ledger knows it.
    const end = Date.now() + SAVE_MS
    while (tab.waiting.size > 0 && Date.now() < end) {
      await tab.collect()
      if (tab.waiting.size > 0) await sleep(20)
    }
    if (tab.waiting.size > 0) {
      mark.state = 'unknown'
      this.run.records.violation('not saved in time', `${mark.text} of ${this.key}`)
    }
    await tab.page.close({ runBeforeUnload: false })
    return mark
  }

  /** Opens the tabs for `beforeKill`, so that nothing but typing is left to do there. */
  async prepare(): Promise<Tab[]> {
    this.#waiting = true
    await until(() => this.#idle, SAVE_MS, 'the closer to be ready')
    const tabs = await Promise.all([1, 2, 3, 4].map(() => this.openTab()))
    await Promise.all(tabs.map((tab) => tab.goto(this.pageId)))
    return tabs
  }

  /**
   * Two tabs are closed at "Saved" some seconds before the kill. A third one types without a break until the app is
   * gone and is closed then, so it cannot send anything again: what it showed as saved is only with the server. In the
   * last one a word is typed in the moment of the kill, and it stays open. `kill` answers when the app was gone.
   */
  async beforeKill([first, second, third, last]: Tab[], kill: () => Promise<number>): Promise<void> {
    const { probes, ledger } = this.run
    const note = 'tab closed at "Saved" shortly before the kill'
    const marks: { mark: Mark; tabClosed: boolean }[] = []
    for (const tab of [first!, second!]) {
      const mark = await this.#typeAndClose(tab, note)
      if (mark) marks.push({ mark, tabClosed: true })
    }
    let killedAt: number | null = null
    const typing = (async () => {
      if (!(await third!.caretAtEnd(this.own))) return
      while (killedAt === null) {
        const mark = this.mark(TYPED_UNTIL_KILL)
        marks.push({ mark, tabClosed: true })
        await third!.page.keyboard.type(` ${mark.text}`, { delay: 10 })
        await third!.expectSaved(mark)
        await sleep(200)
      }
    })()
    await sleep(TYPING_BEFORE_KILL_MS)
    this.#last = last!
    // Not where the third tab types: letters typed at the same place in the same moment may mix.
    const placed = await last!.caretAtEnd(todoBlock(this.key, 1))
    const killed = kill()
    if (placed) {
      const mark = this.mark('typed in the moment of the kill')
      await last!.page.keyboard.type(` ${mark.text}`, { delay: 10 })
      await last!.expectSaved(mark)
      marks.push({ mark, tabClosed: false })
    }
    killedAt = await killed
    await typing
    await Promise.all([third!.collect(), last!.collect()])
    await third!.page.close({ runBeforeUnload: false })
    for (const { mark, tabClosed } of marks) {
      const saved = mark.confirmedAt !== null && mark.confirmedAt <= killedAt
      probes.push({ mark: mark.text, savedBeforeKillMs: saved ? killedAt - mark.confirmedAt! : null, tabClosed })
      // Never shown as saved, and the tab is gone: it may be lost. The browser warns before closing such a tab.
      if (tabClosed && ledger.get(mark.text)?.state === 'sending') mark.state = 'unknown'
    }
    this.#waiting = false
  }
}

/** The word a reader tries to write. It must not be anywhere at the end. */
export const INTRUDER = 'Intruder'

/** May only read, and tries everything else. */
export class Reader implements Actor {
  readonly name = 'reader'
  readonly #run: Run
  readonly #random: Random
  #tab: Tab | null = null

  constructor(run: Run) {
    this.#run = run
    this.#random = new Random(run.seed, 'reader')
  }

  openTabs() {
    return this.#tab ? [{ tab: this.#tab, pageId: this.#run.world.pages.main }] : []
  }

  async work(): Promise<void> {
    const { world, records, monitor, ledger } = this.#run
    const person = world.people.reader
    const tab = await Tab.open(person.context, { monitor, ledger, url: config.url, who: 'reader' })
    this.#tab = tab
    await tab.goto(world.pages.main)
    const mcp = new McpAgent(monitor, config.url, 'reader (agent)', person.token)
    const attempts = writeAttempts(world)
    for (let turn = 0; !this.#run.stopping; turn++) {
      await this.#typeAnyway(tab)
      const [what, method, path, body] = attempts[turn % attempts.length]!
      const answer = await person.api.send(method, path, body).catch((error: unknown) => {
        if (error instanceof NoAnswer) return null
        throw error
      })
      if (answer) {
        records.refusals.push({ who: 'reader', what, status: answer.status })
        if (answer.status < 400) records.violation('a reader could write', `${what}: ${answer.status}`)
      }
      if (turn % 3 === 0) await this.#tryAsAgent(mcp)
      if (turn % 3 === 1) await this.#lookForSecret()
      await sleep(this.#random.around(short ? 1000 : 4000))
    }
    await mcp.close()
  }

  async #typeAnyway(tab: Tab): Promise<void> {
    const { records } = this.#run
    const editor = tab.page.getByTestId('editor-content')
    if ((await editor.getAttribute('contenteditable')) !== 'false')
      records.violation('a reader has an editor that can be edited', await tab.state())
    const state = await tab.state()
    if (state === 'saved' || state === 'saving') records.violation('a reader sees a save label', state)
    await tab.page.evaluate(() =>
      document.querySelector<HTMLElement>('[data-testid="editor-content"] .bn-inline-content')?.click(),
    )
    await tab.page.keyboard.type(INTRUDER)
    if ((await tab.text()).includes(INTRUDER))
      records.violation('typing of a reader changed the page', 'on her own screen')
    await tab.collect()
  }

  async #tryAsAgent(mcp: McpAgent): Promise<void> {
    const { world, records } = this.#run
    const calls: [string, Record<string, unknown>][] = [
      ['edit_page', { pageId: world.pages.main, operations: [{ op: 'append', markdown: INTRUDER }] }],
      ['create_page', { parentId: world.folders[0], title: INTRUDER }],
      ['update_page', { pageId: world.folders[0], title: INTRUDER }],
      ['get_page', { pageId: world.pages.guarded }],
      ['update_properties', { pageId: world.rows.contested, set: { Notes: INTRUDER } }],
    ]
    const [tool, args] = this.#random.pick(calls)
    const answer = await mcp.call(tool, args).catch((error: unknown) => {
      if (error instanceof NoAnswer) return null
      throw error
    })
    if (!answer || answer.outcome === 'internal') return
    records.refusals.push({ who: 'reader (agent)', what: tool, status: answer.outcome })
    if (answer.outcome !== 'refused')
      records.violation('a reader could do more as an agent', `${tool}: ${answer.text.slice(0, 200)}`)
  }

  /** The guarded page must not show up anywhere: not in the search, the tree, or its own address. */
  async #lookForSecret(): Promise<void> {
    const { world, records } = this.#run
    const { api } = world.people.reader
    try {
      const page = await api.send<WikiPage>('GET', `/pages/${world.pages.guarded}`)
      const content = await api.send('GET', `/pages/${world.pages.guarded}/content`)
      const found = await api.send<SearchResult>('GET', `/search?q=${SECRET_TITLE}`)
      const tree = await api.send<TreeNode[]>('GET', `/spaces/${world.spaceId}/tree`)
      const answers: [string, number, unknown][] = [
        ['page', page.status, page.body],
        ['content', content.status, content.body],
        ['search', found.status, found.body],
        ['tree', tree.status, tree.body],
      ]
      for (const [what, status, body] of answers) {
        const leaked =
          JSON.stringify(body).includes(SECRET_TITLE) || ((what === 'page' || what === 'content') && status < 400)
        if (leaked) records.violation('a reader learned about a hidden page', `${what}: ${status}`)
      }
    } catch (error) {
      if (!(error instanceof NoAnswer)) throw error
    }
  }
}

function writeAttempts(world: World): [string, Method, string, unknown][] {
  const { pages, folders, rows, spaceId, people } = world
  const notes = property(world, 'Notes').id
  return [
    ['rename a page', 'PATCH', `/pages/${pages.main}`, { title: INTRUDER }],
    ['create a page', 'POST', '/pages', { spaceId, title: INTRUDER }],
    ['edit content', 'POST', `/pages/${pages.main}/edits`, { operations: [{ op: 'append', markdown: INTRUDER }] }],
    ['delete a page', 'DELETE', `/pages/${pages.second}`, undefined],
    ['move a page', 'POST', `/pages/${folders[0]}/move`, { spaceId, parentId: folders[1] }],
    ['set a property', 'PATCH', `/pages/${rows.contested}/properties`, { set: { [notes]: INTRUDER } }],
    ['comment', 'POST', `/pages/${pages.main}/threads`, { body: INTRUDER }],
    [
      'change access',
      'PUT',
      `/pages/${pages.main}/grants`,
      { grants: [{ subject: { kind: 'user', id: people.reader.id }, role: 'full' }] },
    ],
    ['save a version', 'POST', `/pages/${pages.main}/versions`, { name: INTRUDER }],
  ]
}
