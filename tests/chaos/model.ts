import { closeSync, openSync, writeSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider'
import { COLLAB_PATH, encodeCollabToken } from '@twigpage/schema/editor'
import WebSocket from 'ws'
import * as Y from 'yjs'
import { LOST_WORDS_VERSION_NAME } from '../../apps/server/src/docs/live.ts'
import { createPage, paragraphs } from '../../apps/server/test/docs/helpers.ts'
import {
  createTemplate,
  createTestApp,
  DEV_HOST,
  dropTemplate,
  type TestApp,
  type TestUser,
} from '../../apps/server/test/harness.ts'
import {
  type Child,
  containers,
  count,
  generator,
  plainText,
  sleep,
  startChild,
  stopChild,
  tcpProxy,
  textOfBlock,
} from './support.ts'

/**
 * Model-based random test of live editing. Several pages, people typing through Hocuspocus providers, agents editing
 * through the HTTP API, and at random moments: the server killed (SIGKILL) and restarted, the database connections
 * cut, clients offline with edits, versions restored, pages moved, trashed and restored, access withdrawn and granted,
 * comments set and removed, blocks moved between pages, version jobs.
 *
 * Every client writes unique marks and records which ones the server confirmed and which it deleted itself. At the end
 * nothing confirmed may be missing (unless the version saved before a restore has it, or the version that keeps words
 * whose block was gone), nothing may be doubled (unless a restore brought it back), all replicas must be equal, and the
 * stored document must equal the live one.
 *
 *   node --import tsx tests/chaos/model.ts --seed 7 --duration 240
 *
 * Each actor draws from its own generator seeded by `--seed`, so a seed repeats the same decisions per actor; the
 * interleaving depends on timing. The step log goes to `.tmp/chaos/model-<seed>.log`.
 */

const { values } = parseArgs({
  options: {
    seed: { type: 'string', default: String(Date.now() % 100_000) },
    duration: { type: 'string', default: '240' },
    log: { type: 'string' },
  },
})
const SEED = Number(values.seed)
const DURATION_MS = Number(values.duration) * 1000
const LOG = values.log ?? `${import.meta.dirname}/../../.tmp/chaos/model-${SEED}.log`
const PAGES = 4
const PEOPLE = 3
const CLIENTS = 6
const AGENTS = 5
const MARK = /[CA]\d+n\d+Z/g

// Randomness and log --------------------------------------------------------------------------------------------------

type Rng = ReturnType<typeof generator>

const logFile = openSync(LOG, 'w')
const started = performance.now()
const startedAt = Date.now()
function log(actor: string, step: string): void {
  writeSync(logFile, `${((performance.now() - started) / 1000).toFixed(3)} ${actor} ${step}\n`)
}

// Shared state --------------------------------------------------------------------------------------------------------

interface World {
  app: TestApp
  server: Child | null
  url: string
  port: number
  config: object
  proxy: Awaited<ReturnType<typeof tcpProxy>>
  owner: TestUser
  people: TestUser[]
  space: string
  parent: string
  pages: string[]
  trashed: Set<string>
  /** Person index -> role on the space, as currently granted. */
  roles: ('edit' | 'view' | null)[]
  agentUsers: TestUser[]
  agentTokens: string[]
  /** Marks of every version a restore went back to: they may come back. */
  restoredMarks: Set<string>
  restores: { pageId: string; at: number }[]
  clients: ModelClient[]
  /** Marks a disconnected client held unsent while its page was restored. Counted to see that a run had such cases. */
  offlineAtRestore: Set<string>
  ending: boolean
  stats: Record<string, number>
  /** Exits of the server that nobody asked for. */
  crashes: string[]
}

const bump = (world: World, key: string) => {
  world.stats[key] = (world.stats[key] ?? 0) + 1
}

interface Reply<T = unknown> {
  status: number
  body: T
}

/** HTTP to the server under test; `null` status 0 when it cannot be reached. */
async function http<T = unknown>(
  world: World,
  who: { cookie?: string; csrf?: string; token?: string },
  method: string,
  path: string,
  body?: unknown,
  binary = false,
): Promise<Reply<T>> {
  try {
    const response = await fetch(`${world.url}/api/v1${path}`, {
      method,
      headers: {
        ...(who.token ? { authorization: `Bearer ${who.token}` } : {}),
        ...(who.cookie ? { cookie: who.cookie, 'x-csrf-token': who.csrf ?? '' } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    })
    if (binary) return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) as T }
    const text = await response.text()
    let parsed: unknown = text
    try {
      parsed = JSON.parse(text)
    } catch {
      // Not JSON: keep the text.
    }
    return { status: response.status, body: parsed as T }
  } catch {
    return { status: 0, body: null as T }
  }
}
const as = (user: TestUser) => ({ cookie: user.cookie, csrf: user.csrfToken })

// Provider clients ----------------------------------------------------------------------------------------------------

class ModelClient {
  readonly id: number
  readonly user: TestUser
  readonly pageId: string
  readonly doc = new Y.Doc()
  readonly rng: Rng
  provider: HocuspocusProvider | null = null
  socket: HocuspocusProviderWebsocket | null = null
  online = false
  readOnly = false
  refusedAt = 0
  /** Typed, not yet confirmed. */
  pending: string[] = []
  readonly confirmed = new Set<string>()
  readonly deleted = new Set<string>()
  counter = 0
  /** Disconnected while its page was restored and not in sync since: typing still goes into the old copy. */
  stale = false
  readonly world: World

  constructor(world: World, id: number, user: TestUser, pageId: string) {
    this.world = world
    this.id = id
    this.user = user
    this.pageId = pageId
    this.rng = generator(SEED * 1000 + id)
  }

  get fragment() {
    return this.doc.getXmlFragment('document')
  }

  connect(): void {
    if (this.provider) return
    const headers = { cookie: this.user.cookie }
    class HeaderSocket extends WebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers })
      }
    }
    const socket = new HocuspocusProviderWebsocket({
      url: `${this.world.url.replace(/^http/, 'ws')}${COLLAB_PATH}`,
      WebSocketPolyfill: HeaderSocket as never,
      delay: 200,
      minDelay: 200,
      maxDelay: 1000,
    })
    const provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: this.pageId,
      document: this.doc,
      token: encodeCollabToken(null),
      onAuthenticationFailed: ({ reason }) => {
        log(`c${this.id}`, `refused ${reason}`)
        this.refusedAt = performance.now()
        // Like a tab that shows the refusal and tries again later: a new provider after a pause.
        this.disconnect()
      },
      onAuthenticated: ({ scope }) => {
        this.readOnly = scope === 'readonly'
      },
    })
    provider.on('unsyncedChanges', ({ number }: { number: number }) => {
      if (number !== 0 || this.readOnly || !provider.isAuthenticated) return
      for (const mark of this.pending) this.confirmed.add(mark)
      this.pending = []
      this.stale = false
    })
    provider.attach()
    this.provider = provider
    this.socket = socket
    this.online = true
  }

  disconnect(): void {
    const { provider, socket } = this
    this.provider = null
    this.socket = null
    this.online = false
    // Destroying inside a provider callback confuses the provider; do it a moment later.
    setTimeout(() => {
      provider?.destroy()
      socket?.destroy()
    }, 0)
  }

  get synced(): boolean {
    return !!this.provider?.isAuthenticated && !this.readOnly && !this.provider.hasUnsyncedChanges
  }

  /** Text nodes of the seed blocks, the only ones clients type into (agents never delete them). */
  #targets(): Y.XmlText[] {
    return [...containers(this.fragment).entries()]
      .filter(([id]) => id.startsWith('b'))
      .map(([, container]) => textOfBlock(container))
      .filter((text): text is Y.XmlText => text !== null)
  }

  type(): void {
    const targets = this.#targets()
    if (targets.length === 0) return
    const text = this.rng.pick(targets)
    const mark = `C${this.id}n${this.counter++}Z`
    this.doc.transact(() => text.insert(text.length, ` ${mark}`))
    this.pending.push(mark)
    if (this.stale) this.world.offlineAtRestore.add(mark)
    log(`c${this.id}`, `type ${mark}${this.online ? '' : ' offline'}${this.stale ? ' stale' : ''}`)
  }

  deleteOwn(): void {
    const own = [...this.confirmed].filter((mark) => !this.deleted.has(mark))
    if (own.length === 0) return
    const mark = this.rng.pick(own)
    for (const text of this.#targets()) {
      const content = text
        .toDelta()
        .map((d: { insert: unknown }) => (typeof d.insert === 'string' ? d.insert : '\0'))
        .join('')
      const at = content.indexOf(` ${mark}`)
      if (at === -1) continue
      this.doc.transact(() => text.delete(at, mark.length + 1))
      this.deleted.add(mark)
      log(`c${this.id}`, `delete ${mark}`)
      return
    }
  }

  async run(until: number): Promise<void> {
    while (performance.now() < until && !this.world.ending) {
      await sleep(this.rng.int(80, 400))
      if (!this.online) {
        if (performance.now() - this.refusedAt > 1500 && this.rng.chance(0.3)) {
          log(`c${this.id}`, 'reconnect')
          this.connect()
        }
      } else if (this.rng.chance(0.008)) {
        log(`c${this.id}`, 'go offline')
        this.disconnect()
        this.refusedAt = performance.now() + this.rng.int(1000, 8000)
        continue
      }
      // A read-only tab does not let people type.
      if (this.online && this.readOnly) continue
      if (this.rng.chance(0.12)) this.deleteOwn()
      else this.type()
    }
  }
}

// Agents --------------------------------------------------------------------------------------------------------------

interface Block {
  id: string
  checksum: string
  markdown: string
  children: Block[]
}

class ModelAgent {
  readonly id: number
  readonly rng: Rng
  readonly world: World
  readonly confirmed = new Set<string>()
  readonly uncertain = new Set<string>()
  readonly deleted = new Set<string>()
  readonly comments: { id: string; pageId: string }[] = []
  counter = 0
  blockCounter = 0

  constructor(world: World, id: number) {
    this.world = world
    this.id = id
    this.rng = generator(SEED * 1000 + 500 + id)
  }

  get #who() {
    return { token: this.world.agentTokens[this.id]! }
  }

  #own(blocks: Block[]): Block[] {
    return blocks.filter((block) => block.id.startsWith(`ag${this.id}x`))
  }

  #outcome(status: number, marks: string[], what: string): void {
    if (status === 200) for (const mark of marks) this.confirmed.add(mark)
    else if (status === 0 || status >= 500) for (const mark of marks) this.uncertain.add(mark)
    bump(this.world, `agent ${what.split(' ')[0]} ${status}`)
    log(`a${this.id}`, `${what} ${marks.join(',')} -> ${status}`)
  }

  async step(): Promise<void> {
    const world = this.world
    const pageId = this.rng.pick(world.pages)
    const read = await http<{ blocks: Block[] }>(world, this.#who, 'GET', `/pages/${pageId}/content?format=blocks`)
    if (read.status !== 200) {
      bump(world, `agent read ${read.status}`)
      return
    }
    const blocks = read.body.blocks
    const own = this.#own(blocks)
    const choice = this.rng.next()
    const mark = () => `A${this.id}n${this.counter++}Z`
    if (own.length > 0 && choice < 0.2) {
      const block = this.rng.pick(own)
      const found = block.markdown.match(new RegExp(`A${this.id}n\\d+Z`, 'g')) ?? []
      if (found.length === 0) return
      const previous = this.rng.pick(found)
      const next = mark()
      const edit = await http(world, this.#who, 'POST', `/pages/${pageId}/edits`, {
        operations: [{ op: 'replace_text', blockId: block.id, find: previous, replace: `${previous} ${next}` }],
      })
      this.#outcome(edit.status, [next], `replace_text ${pageId.slice(-4)}/${block.id}`)
    } else if (own.length > 0 && choice < 0.3) {
      const block = this.rng.pick(own)
      const edit = await http(world, this.#who, 'POST', `/pages/${pageId}/edits`, {
        operations: [{ op: 'delete', blockId: block.id, checksum: block.checksum }],
      })
      const marks = block.markdown.match(MARK) ?? []
      if (edit.status === 200) for (const m of marks) this.deleted.add(m)
      bump(world, `agent delete ${edit.status}`)
      log(`a${this.id}`, `delete ${pageId.slice(-4)}/${block.id} (${marks.join(',')}) -> ${edit.status}`)
    } else if (own.length > 0 && choice < 0.4) {
      const target = this.rng.pick(world.pages.filter((p) => p !== pageId))
      const moving = [this.rng.pick(own).id]
      const move = await http(world, this.#who, 'POST', `/pages/${pageId}/move-blocks`, {
        blockIds: moving,
        targetPageId: target,
      })
      bump(world, `agent move ${move.status}`)
      log(`a${this.id}`, `move ${moving.join(',')} ${pageId.slice(-4)} -> ${target.slice(-4)}: ${move.status}`)
    } else if (own.length > 0 && choice < 0.48) {
      const block = this.rng.pick(own)
      const found = block.markdown.match(MARK) ?? []
      if (found.length === 0) return
      const thread = await http<{ comments: { id: string }[] }>(world, this.#who, 'POST', `/pages/${pageId}/threads`, {
        blockId: block.id,
        passage: { text: this.rng.pick(found), occurrence: 0 },
        body: 'A comment.',
      })
      if (thread.status >= 200 && thread.status < 300 && thread.body.comments[0])
        this.comments.push({ id: thread.body.comments[0].id, pageId })
      bump(world, `agent comment ${thread.status}`)
      log(`a${this.id}`, `comment on ${pageId.slice(-4)}/${block.id} -> ${thread.status}`)
    } else if (this.comments.length > 0 && choice < 0.55) {
      const comment = this.comments.splice(this.rng.int(0, this.comments.length - 1), 1)[0]!
      const removed = await http(world, this.#who, 'DELETE', `/comments/${comment.id}`)
      bump(world, `agent uncomment ${removed.status}`)
      log(`a${this.id}`, `uncomment ${comment.id.slice(-4)} -> ${removed.status}`)
    } else if (choice < 0.58) {
      const version = await http(world, this.#who, 'POST', `/pages/${pageId}/versions`, { name: `agent ${this.id}` })
      bump(world, `agent version ${version.status}`)
      log(`a${this.id}`, `version ${pageId.slice(-4)} -> ${version.status}`)
    } else {
      const next = mark()
      const id = `ag${this.id}x${this.blockCounter++}`
      const after = blocks.length > 0 ? this.rng.pick(blocks).id : null
      const edit = await http(world, this.#who, 'POST', `/pages/${pageId}/edits`, {
        operations: [{ op: 'insert', after, blocks: [{ id, type: 'paragraph', content: `Agent ${next}` }] }],
      })
      this.#outcome(edit.status, [next], `insert ${pageId.slice(-4)}/${id}`)
    }
  }

  async run(until: number): Promise<void> {
    while (performance.now() < until && !this.world.ending) {
      await this.step()
      await sleep(this.rng.int(300, 1500))
    }
  }
}

// Chaos ---------------------------------------------------------------------------------------------------------------

async function launch(world: World): Promise<void> {
  const server = await startChild(world.config, world.port, { output: childOutput })
  server.child.on('exit', (code, signal) => {
    if (world.server !== server) return
    world.crashes.push(`server exited by itself (code ${code}, signal ${signal})`)
    log('chaos', `SERVER CRASHED code ${code} signal ${signal}; restarting`)
    world.server = null
    void launch(world)
  })
  world.server = server
  world.url = server.url
  world.port = Number(new URL(server.url).port)
}

async function restartServer(world: World, kill: boolean): Promise<void> {
  const server = world.server
  world.server = null
  if (server) await stopChild(server, kill ? 'SIGKILL' : 'SIGTERM')
  await launch(world)
}

async function setGrants(world: World): Promise<number> {
  const grants = [
    { subject: { kind: 'user', id: world.owner.id }, role: 'full' },
    ...world.agentUsers.map((user) => ({ subject: { kind: 'user', id: user.id }, role: 'edit' })),
    ...world.people.flatMap((user, index) => {
      const role = world.roles[index]
      return role ? [{ subject: { kind: 'user', id: user.id }, role }] : []
    }),
  ]
  const reply = await http(world, as(world.owner), 'PUT', `/spaces/${world.space}/grants`, { grants })
  return reply.status
}

const marksOf = (state: Uint8Array): string[] => {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, state)
  return plainText(doc.getXmlFragment('document')).match(MARK) ?? []
}

async function chaosStep(world: World, rng: Rng): Promise<void> {
  const roll = rng.next()
  const page = rng.pick(world.pages)
  const short = page.slice(-4)
  if (roll < 0.12) {
    const kill = rng.chance(0.8)
    log('chaos', `${kill ? 'SIGKILL' : 'SIGTERM'} server`)
    bump(world, kill ? 'server killed' : 'server stopped')
    await restartServer(world, kill)
    log('chaos', 'server up')
  } else if (roll < 0.24) {
    const ms = rng.int(1500, 6000)
    log('chaos', `database cut for ${ms} ms`)
    bump(world, 'database cut')
    world.proxy.cut(true)
    await sleep(ms)
    world.proxy.cut(false)
    log('chaos', 'database back')
  } else if (roll < 0.38) {
    const list = await http<{ items: { id: string; kind: string }[] }>(
      world,
      as(world.owner),
      'GET',
      `/pages/${page}/versions?limit=50`,
    )
    if (list.status !== 200 || list.body.items.length === 0) return
    const version = rng.pick(list.body.items)
    const bytes = await http<Uint8Array>(world, as(world.owner), 'GET', `/versions/${version.id}/ydoc`, undefined, true)
    if (bytes.status !== 200) return
    for (const mark of marksOf(bytes.body)) world.restoredMarks.add(mark)
    for (const client of world.clients)
      if (client.pageId === page && !client.provider?.isAuthenticated) {
        client.stale = true
        for (const mark of client.pending) world.offlineAtRestore.add(mark)
      }
    const at = performance.now()
    const restored = await http(world, as(world.owner), 'POST', `/versions/${version.id}/restore`)
    world.restores.push({ pageId: page, at })
    bump(world, `restore ${restored.status}`)
    log('chaos', `restore ${short} to ${version.kind} ${version.id.slice(-4)} -> ${restored.status}`)
  } else if (roll < 0.48) {
    const parentId = rng.chance(0.5) ? world.parent : null
    const moved = await http(world, as(world.owner), 'POST', `/pages/${page}/move`, { spaceId: world.space, parentId })
    bump(world, `page move ${moved.status}`)
    log('chaos', `move page ${short} under ${parentId ? 'parent' : 'space'} -> ${moved.status}`)
  } else if (roll < 0.56) {
    if (world.trashed.has(page)) return
    const trashed = await http(world, as(world.owner), 'DELETE', `/pages/${page}`)
    log('chaos', `trash ${short} -> ${trashed.status}`)
    bump(world, `trash ${trashed.status}`)
    if (trashed.status !== 200) return
    world.trashed.add(page)
    const ms = rng.int(1000, 5000)
    setTimeout(() => void restorePage(world, page), ms)
  } else if (roll < 0.7) {
    const person = rng.int(0, PEOPLE - 1)
    const role = rng.chance(0.5) ? 'view' : null
    world.roles[person] = role
    const status = await setGrants(world)
    log('chaos', `person ${person} -> ${role ?? 'no access'}: ${status}`)
    bump(world, `access withdrawn ${status}`)
    const ms = rng.int(1500, 6000)
    setTimeout(() => {
      world.roles[person] = 'edit'
      void setGrants(world).then((back) => log('chaos', `person ${person} -> edit: ${back}`))
    }, ms)
  } else if (roll < 0.85) {
    const result = await world.server?.call('autoVersions').then(
      () => 'ok',
      (error: unknown) => String(error),
    )
    bump(world, 'version job')
    log('chaos', `version job: ${result}`)
  } else if (roll < 0.88) {
    const result = await world.server?.call('rederive').then(
      (n) => `derived ${n}`,
      (error: unknown) => String(error),
    )
    log('chaos', `derive job: ${result}`)
  } else {
    // Many tabs of one person: a few more connections that open the page and go away again.
    const tabs = Array.from({ length: rng.int(2, 6) }, (_, i) => {
      const tab = new ModelClient(world, 100 + i, world.owner, page)
      tab.connect()
      return tab
    })
    log('chaos', `${tabs.length} extra tabs on ${short}`)
    await sleep(rng.int(500, 3000))
    for (const tab of tabs) tab.disconnect()
  }
}

async function restorePage(world: World, pageId: string): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const reply = await http(world, as(world.owner), 'POST', `/pages/${pageId}/restore`)
    log('chaos', `restore page ${pageId.slice(-4)} -> ${reply.status}`)
    if (reply.status === 200 || reply.status === 400) {
      world.trashed.delete(pageId)
      return
    }
    await sleep(1000)
  }
}

// Main ----------------------------------------------------------------------------------------------------------------

let childOutput = 0

async function main(): Promise<number> {
  process.env.TWIGPAGE_TEST_RUN = `chaos${SEED}x${process.pid}`
  await createTemplate()
  const app = await createTestApp({
    config: {
      SAVE_DEBOUNCE_MS: '400',
      SAVE_MAX_DEBOUNCE_MS: '3000',
      VERSION_IDLE_MINUTES: '0.05',
      VERSION_INTERVAL_MINUTES: '0.3',
      LOG_LEVEL: 'error',
    },
  })
  childOutput = openSync(LOG.replace(/\.log$/, '.server.log'), 'w')
  const proxy = await tcpProxy(DEV_HOST, 5440)
  const databaseUrl = new URL(app.config.DATABASE_URL)
  databaseUrl.host = `127.0.0.1:${proxy.port}`
  const config = { ...app.config, DATABASE_URL: databaseUrl.toString(), DATABASE_POOL_SIZE: 6 }
  const clients: ModelClient[] = []
  const world: World = {
    app,
    server: null,
    url: '',
    port: 0,
    config,
    proxy,
    owner: await app.user('Owner'),
    people: [],
    space: '',
    parent: '',
    pages: [],
    trashed: new Set(),
    roles: Array.from({ length: PEOPLE }, () => 'edit' as const),
    agentUsers: [],
    agentTokens: [],
    restoredMarks: new Set(),
    restores: [],
    clients,
    offlineAtRestore: new Set(),
    ending: false,
    stats: {},
    crashes: [],
  }
  const problems: string[] = []
  try {
    world.space = await app.space({ [world.owner.id]: 'full' })
    for (let p = 0; p < PEOPLE; p++) world.people.push(await app.user(`Person ${p}`))
    for (let a = 0; a < AGENTS; a++) {
      const user = await app.user(`Agent ${a}`)
      world.agentUsers.push(user)
      world.agentTokens.push(await user.token('write'))
    }
    world.parent = await createPage(app, world.space, { blocks: paragraphs('parent') }, 'Parent')
    for (let p = 0; p < PAGES; p++)
      world.pages.push(
        await createPage(
          app,
          world.space,
          { blocks: Array.from({ length: 5 }, (_, i) => ({ id: `b${i}`, type: 'paragraph', content: `Seed ${i}` })) },
          `Chaos ${p}`,
        ),
      )
    await launch(world)
    if ((await setGrants(world)) !== 200) throw new Error('grants could not be set')
    log('setup', `seed ${SEED}, pages ${world.pages.map((p) => p.slice(-4)).join(' ')}, server ${world.url}`)

    for (let c = 0; c < CLIENTS; c++) {
      const client = new ModelClient(world, c, world.people[c % PEOPLE]!, world.pages[c % PAGES]!)
      client.connect()
      clients.push(client)
    }
    const agents = Array.from({ length: AGENTS }, (_, a) => new ModelAgent(world, a))
    const until = performance.now() + DURATION_MS
    const chaosRng = generator(SEED * 1000 + 999)
    const chaos = (async () => {
      while (performance.now() < until) {
        await sleep(chaosRng.int(2000, 7000))
        if (performance.now() >= until) break
        await chaosStep(world, chaosRng)
      }
    })()
    await Promise.all([...clients.map((c) => c.run(until)), ...agents.map((a) => a.run(until)), chaos])

    // End: everything back to normal, then wait until every client is in sync.
    world.ending = true
    log('end', 'settling')
    proxy.cut(false)
    world.roles = world.roles.map(() => 'edit')
    for (let attempt = 0; (await setGrants(world)) !== 200 && attempt < 30; attempt++) await sleep(1000)
    for (const pageId of [...world.trashed]) await restorePage(world, pageId)
    await sleep(500)
    const deadline = performance.now() + 90_000
    while (performance.now() < deadline) {
      for (const client of clients) if (!client.online) client.connect()
      if (clients.every((client) => client.synced)) break
      await sleep(500)
    }
    for (const client of clients)
      if (!client.synced)
        problems.push(`client ${client.id} never got in sync (${client.pending.length} unconfirmed marks)`)
    await sleep(2000)

    // Replicas: every client of a page and a fresh reader see the same document.
    const readers = world.pages.map((pageId, index) => {
      const reader = new ModelClient(world, 200 + index, world.owner, pageId)
      reader.connect()
      return reader
    })
    const readDeadline = performance.now() + 20_000
    while (performance.now() < readDeadline && !readers.every((r) => r.provider?.isSynced)) await sleep(200)
    await sleep(1000)
    for (const [index, pageId] of world.pages.entries()) {
      const live = readers[index]!.fragment.toJSON()
      for (const client of clients.filter((c) => c.pageId === pageId))
        if (client.fragment.toJSON() !== live) problems.push(`client ${client.id} differs from the server on ${pageId}`)
    }
    for (const reader of readers) reader.disconnect()
    for (const client of clients) client.disconnect()
    await sleep(500)
    // The stored document equals the live one after a clean stop.
    const last = world.server
    world.server = null
    if (last) await stopChild(last, 'SIGTERM')
    problems.push(...world.crashes)
    const stored = new Map<string, string>()
    const storedDocs = new Map<string, Y.Doc>()
    for (const [index, pageId] of world.pages.entries()) {
      const row = await app.ctx.db
        .selectFrom('page_docs')
        .select('ydoc')
        .where('page_id', '=', pageId)
        .executeTakeFirstOrThrow()
      const doc = new Y.Doc()
      Y.applyUpdate(doc, new Uint8Array(row.ydoc))
      const json = doc.getXmlFragment('document').toJSON()
      if (json !== readers[index]!.fragment.toJSON()) problems.push(`stored document of ${pageId} differs from live`)
      stored.set(pageId, plainText(doc.getXmlFragment('document')))
      storedDocs.set(pageId, doc)
    }

    // Marks.
    const all = [...stored.values()].join('\n')
    const counts = new Map<string, number>()
    for (const mark of all.match(MARK) ?? []) counts.set(mark, (counts.get(mark) ?? 0) + 1)
    const beforeRestore = new Set<string>()
    const withoutBlock = new Set<string>()
    const versions = await app.ctx.db
      .selectFrom('page_versions')
      .select(['ydoc', 'kind', 'name', 'page_id', 'created_at'])
      .where('page_id', 'in', world.pages)
      .orderBy('created_at')
      .execute()
    for (const version of versions) {
      const kept =
        version.kind === 'before_restore'
          ? beforeRestore
          : version.name === LOST_WORDS_VERSION_NAME
            ? withoutBlock
            : null
      if (kept) for (const mark of marksOf(new Uint8Array(version.ydoc))) kept.add(mark)
    }
    const confirmed = new Set<string>()
    const deleted = new Set<string>()
    const uncertain = new Set<string>()
    let unconfirmed = 0
    for (const client of clients) {
      for (const mark of client.confirmed) confirmed.add(mark)
      for (const mark of client.deleted) deleted.add(mark)
      unconfirmed += client.pending.length
    }
    for (const agent of agents) {
      for (const mark of agent.confirmed) confirmed.add(mark)
      for (const mark of agent.deleted) deleted.add(mark)
      for (const mark of agent.uncertain) uncertain.add(mark)
    }
    let removedByRestore = 0
    let backByRestore = 0
    let keptAside = 0
    for (const mark of confirmed) {
      const n = counts.get(mark) ?? 0
      if (n === 0 && !deleted.has(mark)) {
        if (beforeRestore.has(mark)) removedByRestore++
        else if (withoutBlock.has(mark)) keptAside++
        else problems.push(`confirmed mark ${mark} is missing and in no version that explains it`)
      }
    }
    for (const [mark, n] of counts) {
      if (n > 1) {
        if (world.restoredMarks.has(mark)) backByRestore++
        else problems.push(`mark ${mark} appears ${n} times`)
      }
      if (deleted.has(mark) && !world.restoredMarks.has(mark)) problems.push(`deleted mark ${mark} is back`)
      if (!confirmed.has(mark) && !uncertain.has(mark) && !deleted.has(mark))
        problems.push(`mark ${mark} was never written as far as the model knows`)
    }

    // Where each mark of a problem is now and which versions hold it, to tell what brought it back or lost it.
    for (const mark of new Set(problems.flatMap((problem) => problem.match(MARK) ?? []))) {
      const places: string[] = []
      for (const [pageId, doc] of storedDocs)
        for (const [id, container] of containers(doc.getXmlFragment('document')))
          if (count(plainText(container), mark) > 0) places.push(`${pageId.slice(-4)}/${id}`)
      const held = versions
        .filter((version) => marksOf(new Uint8Array(version.ydoc)).includes(mark))
        .map(
          (version) =>
            `${version.page_id.slice(-4)} ${version.kind}${version.name ? ` "${version.name}"` : ''} at ${((new Date(version.created_at).getTime() - startedAt) / 1000).toFixed(3)}`,
        )
      log('diagnose', `${mark} now in [${places.join(', ')}]; versions holding it: ${held.join('; ') || 'none'}`)
    }

    const summary = [
      `seed ${SEED}: ${(DURATION_MS / 1000).toFixed(0)} s, ${PAGES} pages, ${CLIENTS} clients, ${AGENTS} agents`,
      `marks: ${confirmed.size} confirmed, ${uncertain.size} uncertain, ${deleted.size} deleted by their writer, ${unconfirmed} never confirmed`,
      `explained by restores: ${removedByRestore} removed (in the version before), ${backByRestore} doubled; ${world.restores.length} restores, ${world.offlineAtRestore.size} marks held offline meanwhile`,
      `typed into a block that was gone, kept in a version: ${keptAside}`,
      `events: ${Object.entries(world.stats)
        .sort()
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')}`,
      `versions: ${versions.length}; stored sizes: ${[...stored.values()].map((t) => t.length).join(' ')} chars`,
      problems.length === 0
        ? 'RESULT ok'
        : `RESULT ${problems.length} problems:\n  ${problems.slice(0, 40).join('\n  ')}`,
    ].join('\n')
    log('end', summary.replaceAll('\n', ' | '))
    console.log(summary)
    return problems.length === 0 ? 0 : 1
  } finally {
    for (const client of clients) client.disconnect()
    const server = world.server
    world.server = null
    if (server) await stopChild(server, 'SIGKILL')
    await proxy.close()
    await app.close()
    await dropTemplate()
    closeSync(logFile)
    if (childOutput) closeSync(childOutput)
  }
}

process.exitCode = await main()
// Providers may keep timers; the result is printed.
setTimeout(() => process.exit(process.exitCode), 500).unref()
