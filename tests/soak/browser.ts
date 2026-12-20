import type { BrowserContext, Page, WebSocketRoute } from '@playwright/test'
import type { Ledger, Mark } from './ledger.ts'
import type { Monitor } from './monitor.ts'
import { errorText, sleep } from './util.ts'

/** What the test looks at inside a page, measured there, because a round trip to the browser would be too slow. */
interface Probe {
  /** The right time, also in the browser of a person whose clock is wrong. */
  now(): number
  /** Marks that should show "Saved": mark -> time it was typed. */
  expect: Map<string, number>
  /** Marks the person removed: mark -> time. */
  expectGone: Map<string, number>
  saved: [string, number][]
  gone: [string, number][]
  /** Marks seen in the page so far, and when those were seen that the test has not collected yet. */
  known: Set<string>
  seen: [string, number][]
  keys: number[]
  states: [number, string][]
}
declare global {
  interface Window {
    __soak: Probe
  }
}

/**
 * Runs in every page of a person whose computer has the wrong time. Only `Date` is replaced: timers, frames and
 * `performance` work with elapsed time, which a wrong clock does not change.
 */
export function shiftClock(ms: number): void {
  const Right = Date
  const now = () => Right.now() + ms
  window.Date = new Proxy(Right, {
    construct: (target, args, caller) => Reflect.construct(target, args.length === 0 ? [now()] : args, caller),
    apply: () => new Right(now()).toString(),
    get: (target, key) => (key === 'now' ? now : Reflect.get(target, key)),
  })
  Right.prototype.constructor = window.Date
}

/** Runs in every page before the app starts. Self-contained: it is sent to the browser as text. */
function installProbe(): void {
  // After a key press, React needs a moment to show "Saving". A "Saved" younger than this says nothing about the key.
  const SETTLE_MS = 150
  const now = () => Math.round(performance.timeOrigin + performance.now())
  const probe: Probe = {
    now,
    expect: new Map(),
    expectGone: new Map(),
    saved: [],
    gone: [],
    known: new Set(),
    seen: [],
    keys: [],
    states: [],
  }
  window.__soak = probe
  const editor = () => document.querySelector('[data-testid="editor-content"]')
  const label = () => document.querySelector('[data-testid="save-state"]')?.getAttribute('data-state') ?? 'none'
  const look = (text: string | null) => {
    if (!text) return
    for (const mark of text.match(/Q[a-z]\d{5}z/g) ?? []) {
      if (probe.known.has(mark)) continue
      probe.known.add(mark)
      probe.seen.push([mark, now()])
    }
  }
  let keyAt = 0
  document.addEventListener(
    'keydown',
    (event) => {
      if ((event.target as Element | null)?.closest?.('[data-testid="editor-content"]')) keyAt = performance.now()
    },
    true,
  )
  new MutationObserver((mutations) => {
    let inside = false
    for (const mutation of mutations) {
      const element = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement
      if (!element?.closest('[data-testid="editor-content"]')) continue
      inside = true
      if (mutation.type === 'characterData') look(mutation.target.textContent)
      else for (const node of mutation.addedNodes) look(node.textContent)
    }
    if (inside && keyAt) {
      const began = keyAt
      keyAt = 0
      requestAnimationFrame(() => probe.keys.push(performance.now() - began))
    }
  }).observe(document, { subtree: true, childList: true, characterData: true })
  let last = ''
  setInterval(() => {
    const state = label()
    if (state !== last) {
      last = state
      probe.states.push([now(), state])
    }
    if (state !== 'saved' || (probe.expect.size === 0 && probe.expectGone.size === 0)) return
    const text = editor()?.textContent
    if (text == null) return
    const at = now()
    for (const [mark, since] of probe.expect)
      if (at - since >= SETTLE_MS && text.includes(mark)) {
        probe.saved.push([mark, at])
        probe.expect.delete(mark)
      }
    for (const [mark, since] of probe.expectGone)
      if (at - since >= SETTLE_MS && !text.includes(mark)) {
        probe.gone.push([mark, at])
        probe.expectGone.delete(mark)
      }
  }, 50)
}

export interface SeenBlock {
  id: string
  type: string
  text: string
}

/** All blocks as they are on the screen, in document order, without the cursors of other people. */
export function readScreen(): SeenBlock[] {
  const root = document.querySelector('[data-testid="editor-content"]')
  if (!root) return []
  const textOf = (element: Element): string => {
    const copy = element.cloneNode(true) as HTMLElement
    for (const extra of copy.querySelectorAll('.bn-collaboration-cursor__base, .ProseMirror-widget')) extra.remove()
    return (copy.textContent ?? '').replace(/[⁠​﻿]/g, '')
  }
  return [...root.querySelectorAll('.bn-block-outer[data-id]')].map((outer) => {
    // The first one in document order is the block's own; blocks drawn by React have more elements around it.
    const content = outer.querySelector('.bn-block-content')
    const type = content?.getAttribute('data-content-type') ?? 'none'
    let text = ''
    if (type === 'table') text = [...content!.querySelectorAll('td, th')].map(textOf).join('|')
    else {
      const inline = content?.querySelector('.bn-inline-content')
      if (inline) text = textOf(inline)
    }
    return { id: outer.getAttribute('data-id')!, type, text }
  })
}

/**
 * Puts the caret into a block: at the end, or before the given text. Answers false if the place does not exist. Keys
 * pressed before the editor has taken over the new selection would work at the old place, so this waits for the
 * selectionchange event and two frames, and then looks whether the caret is still there.
 */
async function placeCaret([blockId, cell, before]: [string, number | null, string | null]): Promise<boolean> {
  const outer = document.querySelector(
    `[data-testid="editor-content"] .bn-block-outer[data-id="${CSS.escape(blockId)}"]`,
  )
  const content = outer?.querySelector('.bn-block-content')
  const target =
    cell === null ? content?.querySelector('.bn-inline-content') : content?.querySelectorAll('td, th')[cell]
  const root = document.querySelector<HTMLElement>('[data-testid="editor-content"]')
  if (!target || !root) return false
  target.scrollIntoView({ block: 'center' })
  root.focus({ preventScroll: true })
  const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest('.bn-collaboration-cursor__base, .ProseMirror-widget')
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  })
  const nodes: Text[] = []
  while (walker.nextNode()) nodes.push(walker.currentNode as Text)
  const selection = document.getSelection()!
  const end = nodes.at(-1)
  let place: [Node, number] = end ? [end, end.data.length] : [target.querySelector('p') ?? target, 0]
  if (before !== null) {
    const node = nodes.find((n) => n.data.includes(before))
    if (!node) return false
    place = [node, node.data.indexOf(before)]
  }
  if (selection.isCollapsed && selection.anchorNode === place[0] && selection.anchorOffset === place[1]) return true
  const taken = new Promise<void>((resolve) => {
    document.addEventListener('selectionchange', () => resolve(), { once: true })
    setTimeout(resolve, 1000)
  })
  selection.collapse(...place)
  await taken
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const now =
    selection.anchorNode &&
    (selection.anchorNode instanceof Element ? selection.anchorNode : selection.anchorNode.parentElement)
  return selection.isCollapsed && now !== null && target.contains(now)
}

/** Selects a text inside a block, as a double click would. Waits like `placeCaret`. */
async function selectText(text: string): Promise<boolean> {
  const root = document.querySelector<HTMLElement>('[data-testid="editor-content"]')
  if (!root) return false
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    const at = node.data.indexOf(text)
    if (at === -1) continue
    node.parentElement!.scrollIntoView({ block: 'center' })
    root.focus({ preventScroll: true })
    const taken = new Promise<void>((resolve) => {
      document.addEventListener('selectionchange', () => resolve(), { once: true })
      setTimeout(resolve, 1000)
    })
    document.getSelection()!.setBaseAndExtent(node, at, node, at + text.length)
    await taken
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return document.getSelection()!.toString() === text
  }
  return false
}

export const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'

/** One browser tab of one person. */
export class Tab {
  readonly who: string
  readonly page: Page
  readonly #ledger: Ledger
  readonly #monitor: Monitor
  readonly #url: string
  #pageId: string | null = null
  #sockets = new Set<WebSocketRoute>()
  #offline = false
  #openedAt = 0
  /** Marks typed in this tab that have not been seen as saved yet. */
  readonly waiting = new Map<string, Mark>()
  readonly leaving = new Map<string, { settle(): void }>()
  /** First sight of other people's marks, for the time from writer to reader. */
  readonly seen = new Map<string, number>()
  readonly states: [number, string][] = []
  crashed = false

  private constructor(monitor: Monitor, ledger: Ledger, url: string, who: string, page: Page) {
    this.#monitor = monitor
    this.#ledger = ledger
    this.#url = url
    this.who = who
    this.page = page
  }

  static async open(
    context: BrowserContext,
    setup: { monitor: Monitor; ledger: Ledger; url: string; who: string; cuttable?: boolean },
  ): Promise<Tab> {
    const page = await context.newPage()
    const { monitor, who } = setup
    const tab = new Tab(monitor, setup.ledger, setup.url, who, page)
    await page.addInitScript(installProbe)
    page.on('pageerror', (error) => monitor.browserError(who, `uncaught: ${error.stack ?? error.message}`, false))
    page.on('crash', () => {
      tab.crashed = true
      monitor.browserError(who, 'the tab crashed', false)
    })
    page.on('console', (message) => {
      if (message.type() !== 'error') return
      // Refused answers (403, 404) appear here too; they are judged by their status below.
      const text = message.text()
      if (/status of 4\d\d/.test(text)) return
      // Says only that the installation under test has no HTTPS.
      if (setup.url.startsWith('http:') && text.startsWith('The Cross-Origin-Opener-Policy header has been ignored'))
        return
      monitor.browserError(
        who,
        `console: ${text}`,
        /Failed to load resource|Failed to fetch dynamically imported|ERR_|WebSocket|net::|status of 5/.test(text),
      )
    })
    page.on('response', (response) => {
      if (response.status() < 500) return
      const path = new URL(response.url()).pathname
      monitor.failure({
        from: Date.now(),
        who,
        what: `browser ${response.request().method()} ${path}`,
        status: response.status(),
        detail: '',
      })
    })
    if (setup.cuttable) await tab.#makeCuttable()
    return tab
  }

  get offline(): boolean {
    return this.#offline
  }

  get pageId(): string | null {
    return this.#pageId
  }

  /** Playwright's offline mode does not end open WebSockets, so the live connection runs through a route. */
  async #makeCuttable(): Promise<void> {
    await this.page.routeWebSocket(/\/collab/, (socket) => {
      if (this.#offline) {
        void socket.close({ code: 1006 })
        return
      }
      this.#sockets.add(socket)
      socket.connectToServer()
      socket.onClose(() => this.#sockets.delete(socket))
    })
  }

  async cut(): Promise<void> {
    this.#offline = true
    await this.page.context().setOffline(true)
    await Promise.all([...this.#sockets].map((socket) => socket.close({ code: 1006 }).catch(() => {})))
    this.#sockets.clear()
  }

  async reconnect(): Promise<void> {
    this.#offline = false
    await this.page.context().setOffline(false)
  }

  /** Opens a page of the wiki and waits for its content. Repeats while the server is away, as a person would. */
  async goto(pageId: string, ms = 120_000): Promise<void> {
    this.#pageId = pageId
    const end = Date.now() + ms
    for (;;) {
      try {
        await this.page.goto(`${this.#url}/p/${pageId}`, { timeout: 30_000 })
        await this.page
          .locator('[data-testid="page-editor"][data-synced="true"]')
          .waitFor({ state: 'visible', timeout: 30_000 })
        this.#openedAt = Date.now()
        return
      } catch (error) {
        if (Date.now() > end)
          throw new Error(`${this.who} cannot open page ${pageId}: ${errorText(error)} Shown: ${await this.#shown()}`)
        await sleep(1000)
      }
    }
  }

  /** What a person sees, for the message of an error. */
  async #shown(): Promise<string> {
    const text = await this.page.locator('body').innerText().catch(errorText)
    return text.replace(/\s+/g, ' ').slice(0, 500)
  }

  async reload(): Promise<void> {
    await this.goto(this.#pageId!)
  }

  state(): Promise<string> {
    return this.page.evaluate(
      () => document.querySelector('[data-testid="save-state"]')?.getAttribute('data-state') ?? 'none',
    )
  }

  blocks(): Promise<SeenBlock[]> {
    return this.page.evaluate(readScreen)
  }

  async text(): Promise<string> {
    return (await this.blocks()).map((block) => block.text).join('\n')
  }

  async blockWith(text: string): Promise<SeenBlock | undefined> {
    return (await this.blocks()).find((block) => block.text.includes(text))
  }

  /** The block the caret is in. */
  currentBlock(): Promise<string | null> {
    return this.page.evaluate(() => {
      const node = document.getSelection()?.anchorNode
      const element = node instanceof Element ? node : node?.parentElement
      return element?.closest('.bn-block-outer')?.getAttribute('data-id') ?? null
    })
  }

  caretAtEnd(blockId: string, cell: number | null = null): Promise<boolean> {
    return this.page.evaluate(placeCaret, [blockId, cell, null] as [string, number | null, string | null])
  }

  caretBefore(blockId: string, text: string): Promise<boolean> {
    return this.page.evaluate(placeCaret, [blockId, null, text] as [string, number | null, string | null])
  }

  select(text: string): Promise<boolean> {
    return this.page.evaluate(selectText, text)
  }

  async paste(plain: string, html?: string): Promise<void> {
    await this.page.evaluate(
      ([text, markup]) => {
        const data = new DataTransfer()
        data.setData('text/plain', text!)
        if (markup) data.setData('text/html', markup)
        document.activeElement!.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
        )
      },
      [plain, html ?? ''],
    )
  }

  /** The mark was typed here: it counts as confirmed when the label says "Saved" while it is on the page. */
  async expectSaved(...marks: Mark[]): Promise<void> {
    for (const mark of marks) this.waiting.set(mark.text, mark)
    await this.page.evaluate(
      (texts) => {
        for (const text of texts) window.__soak.expect.set(text, window.__soak.now())
      },
      marks.map((mark) => mark.text),
    )
  }

  async expectGone(mark: Mark, removal: { settle(): void }): Promise<void> {
    this.leaving.set(mark.text, removal)
    await this.page.evaluate((text) => void window.__soak.expectGone.set(text, window.__soak.now()), mark.text)
  }

  /** Takes what the probe has recorded since the last call. */
  async collect(): Promise<void> {
    if (this.page.isClosed() || this.crashed) return
    const found = await this.page.evaluate(() => {
      const probe = window.__soak
      const result = {
        saved: probe.saved,
        gone: probe.gone,
        keys: probe.keys,
        states: probe.states,
        seen: probe.seen,
      }
      probe.saved = []
      probe.gone = []
      probe.keys = []
      probe.states = []
      probe.seen = []
      return result
    })
    for (const [text, at] of found.saved) {
      const mark = this.waiting.get(text)
      if (!mark) continue
      this.waiting.delete(text)
      this.#ledger.confirm(mark)
      mark.confirmedAt = at
      this.#monitor.time('person: typed until "Saved"', at - mark.at)
    }
    for (const [text] of found.gone) {
      this.leaving.get(text)?.settle()
      this.leaving.delete(text)
    }
    for (const ms of found.keys) this.#monitor.time('person: key until it is on the screen', ms)
    this.states.push(...found.states)
    for (const [text, at] of found.seen) {
      if (this.seen.has(text)) continue
      this.seen.set(text, at)
      const mark = this.#ledger.get(text)
      if (mark && mark.by !== this.who && mark.at > this.#openedAt && !this.#monitor.faultDuring(mark.at, at, this.who))
        this.#monitor.time(
          `${mark.channel === 'agent' ? 'agent sent the edit' : 'person began to type'} until others see it`,
          at - mark.at,
        )
    }
  }

  /** Waits until everything typed here has been shown as saved. Answers false when that does not happen in time. */
  async allSaved(ms: number): Promise<boolean> {
    const end = Date.now() + ms
    for (;;) {
      await this.collect()
      if (this.waiting.size === 0 && this.leaving.size === 0 && (await this.state()) === 'saved') return true
      if (Date.now() > end) return false
      await sleep(100)
    }
  }
}
