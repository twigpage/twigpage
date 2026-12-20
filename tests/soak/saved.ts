import { connect } from 'node:net'
import type { Page as WikiPage } from '@twigpage/schema/api'
import type { TwigpagePartialBlock } from '@twigpage/schema/editor'
import { Tab } from './browser.ts'
import { expected, readPage } from './checks-content.ts'
import { command, prepared } from './commands.ts'
import { config } from './config.ts'
import { ready } from './http.ts'
import type { Mark } from './ledger.ts'
import { McpAgent } from './mcp.ts'
import type { Results } from './results.ts'
import type { Run } from './rules.ts'
import { countOf, errorText, sleep, until } from './util.ts'

/**
 * "Saved" must mean: it is in the database. Nothing shows that better than killing the app in the moment the label
 * appears. The tab is closed before the app starts again, so it cannot bring its text a second time; what the label
 * promised must come from the database. The same holds for the answer an agent gets.
 *
 * This is a part of its own after everything else, on a page of its own, because any other edit that the server stores
 * at that moment would hide the mistake.
 */

const KINDS = {
  typed: 'one person types',
  busy: 'one person types while another one types without a break',
  offline: 'one person types without a network and gets it back',
  agent: 'an agent edits while a person types',
  removed: 'one person removes a word',
} as const
type Kind = keyof typeof KINDS
const ORDER = Object.keys(KINDS) as Kind[]

export interface KillRound {
  kind: Kind
  what: string
  /** From "Saved" (or the answer to the agent) until the kill was sent, and until the app had closed its connections. */
  signalMs: number | null
  goneMs: number | null
  /** Texts that were shown as saved or answered with success in this round. */
  promised: number
  broken: string[]
}

/** How long the label may take to say "Saved". */
const LABEL_MS = 60_000
const PERSON_BLOCK = 'person'
const NEIGHBOUR_BLOCK = 'neighbour'

/**
 * Runs in the page: answers in the moment the label turns to "Saved" while the text is in the editor (or is gone from
 * it), with the time. One frame later it must still say so: until React has drawn a key press, the label is that of
 * the text before.
 */
function labelTurnsSaved([text, present]: [string, boolean]): Promise<number> {
  const label = () => document.querySelector('[data-testid="save-state"]')?.getAttribute('data-state')
  const fits = () =>
    label() === 'saved' &&
    (document.querySelector('[data-testid="editor-content"]')?.textContent ?? '').includes(text) === present
  return new Promise((resolve) => {
    let before = label()
    let fitsSince = 0
    const finish = (at: number) => {
      observer.disconnect()
      clearInterval(timer)
      resolve(at)
    }
    const observer = new MutationObserver(() => {
      const now = label()
      const turned = now === 'saved' && before !== 'saved'
      before = now
      if (!turned || !fits()) return
      const at = window.__soak.now()
      requestAnimationFrame(() => {
        if (fits()) finish(at)
      })
    })
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-state'] })
    // A label that never left "Saved" is a promise, too, once there was time enough to draw another one.
    const timer = setInterval(() => {
      if (!fits()) fitsSince = 0
      else if (fitsSince === 0) fitsSince = window.__soak.now()
      else if (window.__soak.now() - fitsSince > 500) finish(window.__soak.now())
    }, 50)
  })
}

/** An idle connection to the app. It ends when the process is gone, unless a proxy in between keeps it. */
function watchEnd() {
  const { hostname, port, protocol } = new URL(config.url)
  const socket = connect({ host: hostname, port: Number(port) || (protocol === 'https:' ? 443 : 80) })
  let endedAt: number | null = null
  socket.on('error', () => {})
  socket.on('close', () => {
    endedAt ??= Date.now()
  })
  socket.resume()
  return { endedAt: () => endedAt, close: () => void socket.destroy() }
}

class SavedCheck {
  readonly #run: Run
  readonly #pageId = crypto.randomUUID()
  readonly #removable: Mark[] = []
  readonly #reported = new Set<string>()
  readonly rounds: KillRound[] = []

  constructor(run: Run) {
    this.#run = run
  }

  async createPage(removals: number): Promise<void> {
    const { world, ledger } = this.#run
    for (let n = 0; n < removals; n++)
      this.#removable.push(ledger.create('setup', 'rest', this.#pageId, 'word to remove'))
    const paragraph = (id: string, text: string) => ({ id, type: 'paragraph', content: text }) as TwigpagePartialBlock
    await world.people.admin.api.ok<WikiPage>('POST', '/pages', {
      id: this.#pageId,
      spaceId: world.spaceId,
      title: 'What "Saved" promises',
      blocks: [
        paragraph(PERSON_BLOCK, 'One person types here:'),
        paragraph('words', `Words to remove: ${this.#removable.map((mark) => mark.text).join(' ')}.`),
        paragraph(NEIGHBOUR_BLOCK, 'Another one types here:'),
      ],
    })
    ledger.confirm(...this.#removable)
  }

  async round(kind: Kind): Promise<void> {
    const { monitor, ledger } = this.#run
    const round: KillRound = { kind, what: KINDS[kind], signalMs: null, goneMs: null, promised: 0, broken: [] }
    this.rounds.push(round)
    const { killApp, startApp } = config.commands
    const known = new Set(ledger.marks.keys())
    const tab = await this.#open('closer', kind === 'offline')
    const neighbour = kind === 'busy' || kind === 'agent' ? await this.#open('writer') : null
    const kill = prepared(killApp!)
    const end = watchEnd()
    let stop = false
    const noise = neighbour ? this.#typeUntil(neighbour, () => stop) : Promise.resolve()
    try {
      const promisedAt = await this.#promise(kind, tab)
      const fault = monitor.begin('kill')
      const killed = kill.go()
      round.signalMs = Date.now() - promisedAt
      await killed
      await until(() => end.endedAt(), 1000, 'the connection to end', 10).catch(() => null)
      const endedAt = end.endedAt()
      round.goneMs = endedAt && endedAt - promisedAt
      stop = true
      await noise
      // The neighbour's label made promises, too, until the app was gone.
      await neighbour?.collect()
      await this.#close(tab, neighbour)
      await command(startApp!)
      await ready(config.url)
      fault.end = Date.now()
    } catch (error) {
      round.broken.push(`the round could not be finished: ${errorText(error)}`)
      stop = true
      await noise
      await this.#close(tab, neighbour)
    } finally {
      kill.cancel()
      end.close()
    }
    for (const mark of ledger.marks.values()) {
      if (known.has(mark.text)) continue
      if (mark.state === 'confirmed') round.promised++
      else if (mark.state === 'sending') mark.state = 'unknown'
    }
    if (kind === 'removed' && round.signalMs !== null) round.promised++
    await this.#compare(round)
    monitor.note(
      `killed the app ${round.signalMs} ms after "Saved" (${round.what}): ${round.broken.length || 'no'} broken promises`,
    )
  }

  /** Does what the round is about, and answers with the time at which the product said that it is done. */
  async #promise(kind: Kind, tab: Tab): Promise<number> {
    const { ledger, monitor, world } = this.#run
    if (kind === 'agent') {
      const account = world.agents.at(-1)!
      const mcp = new McpAgent(monitor, config.url, account.name, account.token)
      const mark = ledger.create(account.name, 'agent', this.#pageId, 'answered right before a kill')
      try {
        // The connection exists already when the edit is sent, and the neighbour has begun to type.
        await mcp.read('get_page', { pageId: this.#pageId })
        const operations = [{ op: 'append', markdown: `An agent wrote ${mark.text}.` }]
        const answer = await mcp.call('edit_page', { pageId: this.#pageId, operations })
        if (answer.outcome !== 'ok') throw new Error(`edit_page: ${answer.text}`)
        ledger.confirm(mark)
        return mark.confirmedAt!
      } finally {
        void mcp.close().catch(() => {})
      }
    }
    if (kind === 'removed') {
      const mark = this.#removable.shift()!
      if (!(await tab.select(mark.text))) throw new Error(`${mark.text} cannot be selected`)
      const removal = ledger.removing('closer', mark.text)
      const saved = this.#label(tab, mark, false)
      await tab.page.keyboard.press('Backspace')
      const at = await saved
      removal.settle()
      return at
    }
    if (!(await tab.caretAtEnd(PERSON_BLOCK))) throw new Error('no place to type')
    const mark = ledger.create('closer', 'browser', this.#pageId, 'shown as saved right before a kill')
    if (kind === 'offline') {
      await tab.cut()
      await until(async () => (await tab.state()) === 'offline', 10_000, 'the label "offline"')
    }
    const saved = this.#label(tab, mark, true)
    await tab.page.keyboard.type(` ${mark.text}`)
    if (kind === 'offline') await tab.reconnect()
    const at = await saved
    ledger.confirm(mark)
    mark.confirmedAt = at
    return at
  }

  #label(tab: Tab, mark: Mark, present: boolean): Promise<number> {
    const saved = tab.page.evaluate(labelTurnsSaved, [mark.text, present] as [string, boolean])
    const late = sleep(LABEL_MS).then(() => {
      throw new Error(`the label did not say "Saved" within ${LABEL_MS / 1000} s`)
    })
    late.catch(() => {})
    saved.catch(() => {})
    return Promise.race([saved, late])
  }

  async #open(key: 'closer' | 'writer', cuttable = false): Promise<Tab> {
    const { monitor, ledger, world } = this.#run
    const tab = await Tab.open(world.people[key].context, { monitor, ledger, url: config.url, who: key, cuttable })
    await tab.goto(this.#pageId)
    return tab
  }

  async #close(...tabs: (Tab | null)[]): Promise<void> {
    for (const tab of tabs) await tab?.page.close({ runBeforeUnload: false })
  }

  async #typeUntil(tab: Tab, done: () => boolean): Promise<void> {
    if (!(await tab.caretAtEnd(NEIGHBOUR_BLOCK))) return
    while (!done()) {
      const mark = this.#run.ledger.create('writer', 'browser', this.#pageId, 'typed beside, until a kill')
      await tab.page.keyboard.type(` ${mark.text}`, { delay: 10 })
      await tab.expectSaved(mark)
      await sleep(200)
    }
  }

  /** What was promised in this round or an earlier one must be there, exactly once, for programs and in a new browser. */
  async #compare(round: KillRound): Promise<void> {
    const { text } = await readPage(this.#run, this.#pageId)
    for (const mark of this.#run.ledger.marks.values()) {
      if (mark.pageId !== this.#pageId || this.#reported.has(mark.text)) continue
      const count = countOf(text, mark.text)
      const [least, most] = expected(this.#run, mark)
      if (count >= least && count <= most) continue
      this.#reported.add(mark.text)
      const what = count > 1 ? `is there ${count} times` : count < least ? 'is lost' : 'came back'
      round.broken.push(`${mark.text} by ${mark.by} (${mark.note}) ${what}`)
    }
    const tab = await this.#open('closer')
    const shown = await tab.text()
    if (shown.trim() !== text.trim())
      round.broken.push(`a new browser shows "${shown.slice(0, 300)}", the API says "${text.slice(0, 300)}"`)
    await this.#close(tab)
  }
}

/** Kills the app `kills` times. Needs the commands to kill and to start it. */
export async function checkSaved(run: Run, results: Results, kills: number): Promise<KillRound[]> {
  const { killApp, startApp } = config.commands
  if (!killApp || !startApp || config.without.has('kill') || kills === 0) {
    run.monitor.note('the app is not killed right after "Saved"')
    return []
  }
  const check = new SavedCheck(run)
  const kinds = Array.from({ length: kills }, (_, n) => ORDER[n % ORDER.length]!)
  await check.createPage(kinds.filter((kind) => kind === 'removed').length)
  for (const kind of kinds) await check.round(kind)
  const span = (values: (number | null)[]) => {
    const known = values.filter((value) => value !== null)
    return known.length === 0 ? 'unknown' : `${Math.min(...known)} to ${Math.max(...known)} ms`
  }
  const { rounds } = check
  results.add(
    '"Saved" survives a hard kill in the same moment',
    `${rounds.length} kills, sent ${span(rounds.map((round) => round.signalMs))} after the label, app gone after ${span(rounds.map((round) => round.goneMs))}; ${rounds.reduce((sum, round) => sum + round.promised, 0)} promises`,
    rounds.flatMap((round) => round.broken.map((problem) => `${round.what}: ${problem}`)),
  )
  return rounds
}
