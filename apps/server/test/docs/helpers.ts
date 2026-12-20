import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider'
import type { Role } from '@twigpage/schema/api'
import { COLLAB_PATH, encodeCollabToken, type TwigpagePartialBlock } from '@twigpage/schema/editor'
import WebSocket from 'ws'
import * as Y from 'yjs'
import { systemActor } from '../../src/core/actor.ts'
import { newId } from '../../src/core/ids.ts'
import type { TestApp, TestUser } from '../harness.ts'

/** Helpers for the docs tests: pages written directly, provider clients over real WebSockets. */

export async function createPage(
  app: TestApp,
  spaceId: string,
  content: { blocks?: TwigpagePartialBlock[]; markdown?: string } = {},
  title = 'Page',
): Promise<string> {
  const id = newId()
  await app.ctx.transaction(systemActor(), async (tx) => {
    await tx.db
      .insertInto('pages')
      .values({ id, space_id: spaceId, position: `a${id}`, title, access_root: spaceId })
      .execute()
    await app.ctx.docs.create(tx, id, content)
  })
  return id
}

export const paragraphs = (...texts: string[]): TwigpagePartialBlock[] =>
  texts.map((text, i) => ({ id: `p${i}`, type: 'paragraph', content: text }))

export interface Client {
  provider: HocuspocusProvider
  socket: HocuspocusProviderWebsocket
  doc: Y.Doc
  fragment: Y.XmlFragment
  /** Reasons from `onAuthenticationFailed` and close events, in order. */
  reasons: string[]
  readOnly: boolean
  synced: Promise<void>
  destroy(): void
}

export interface ClientOptions {
  user?: TestUser
  token?: string | null
  schemaVersion?: number
  origin?: string
  /** Do not reconnect after the socket closed. */
  noReconnect?: boolean
}

export function connect(app: TestApp, pageId: string, options: ClientOptions = {}): Client {
  const headers: Record<string, string> = {}
  if (options.user) headers['cookie'] = options.user.cookie
  if (options.origin) headers['origin'] = options.origin
  class HeaderSocket extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers })
    }
  }
  const socket = new HocuspocusProviderWebsocket({
    url: `${app.url.replace(/^http/, 'ws')}${COLLAB_PATH}`,
    WebSocketPolyfill: HeaderSocket as never,
    delay: 100,
    minDelay: 100,
    maxDelay: 500,
    ...(options.noReconnect ? { maxAttempts: 1 } : {}),
  })
  const doc = new Y.Doc()
  const reasons: string[] = []
  let resolveSynced!: () => void
  const synced = new Promise<void>((resolve) => {
    resolveSynced = resolve
  })
  const client: Client = {
    socket,
    doc,
    fragment: doc.getXmlFragment('document'),
    reasons,
    readOnly: false,
    synced,
    provider: new HocuspocusProvider({
      websocketProvider: socket,
      name: pageId,
      document: doc,
      token: encodeCollabToken(options.token ?? null, options.schemaVersion),
      onAuthenticationFailed: ({ reason }) => void reasons.push(reason),
      onAuthenticated: ({ scope }) => {
        client.readOnly = scope === 'readonly'
      },
      onClose: ({ event }) => {
        if (event.reason) reasons.push(event.reason)
      },
      onSynced: () => resolveSynced(),
    }),
    destroy() {
      client.provider.destroy()
      socket.destroy()
    },
  }
  client.provider.attach()
  return client
}

/** Waits until `check` holds, polling briefly; fails after `ms`. */
export async function until(check: () => boolean | Promise<boolean>, ms = 10_000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** All text of a fragment, in document order. */
export const textOf = (fragment: Y.XmlFragment): string => {
  const parts: string[] = []
  const walk = (node: Y.XmlElement | Y.XmlText | Y.XmlFragment) => {
    if (node instanceof Y.XmlText) parts.push(node.toString().replace(/<[^>]*>/g, ''))
    else for (const child of node.toArray()) walk(child as Y.XmlElement)
  }
  walk(fragment)
  return parts.join('\n')
}

/** Inserts text into the first text node of the n-th block, like a person typing. */
export function typeInto(client: Client, blockIndex: number, text: string, at = 0): boolean {
  const group = client.fragment.get(0) as Y.XmlElement | undefined
  const container = group?.get(blockIndex) as Y.XmlElement | undefined
  const content = container?.get(0) as Y.XmlElement | undefined
  const node = content?.get(0)
  if (node instanceof Y.XmlText) {
    client.doc.transact(() => node.insert(Math.min(at, node.length), text))
    return true
  }
  return false
}

/** The element of a block, wherever it is on the page. */
export function blockIn(node: Y.XmlFragment | Y.XmlElement, id: string): Y.XmlElement | null {
  for (const child of node.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue
    const found = child.getAttribute('id') === id ? child : blockIn(child, id)
    if (found) return found
  }
  return null
}

/** Types into a block, at its end unless `at` says where. Returns false if it is not there. */
export function typeInBlock(client: Pick<Client, 'doc' | 'fragment'>, id: string, text: string, at?: number): boolean {
  const content = blockIn(client.fragment, id)?.get(0)
  if (!(content instanceof Y.XmlElement)) return false
  client.doc.transact(() => {
    if (!(content.get(0) instanceof Y.XmlText)) content.insert(0, [new Y.XmlText()])
    const node = content.get(0) as Y.XmlText
    node.insert(at ?? node.length, text)
  })
  return true
}

/** Writes a block again at another place among the blocks of the page, like an editor when somebody drags it. */
export function dragBlock(client: Pick<Client, 'doc' | 'fragment'>, id: string, to: number): boolean {
  const block = blockIn(client.fragment, id)
  const group = block?.parent as Y.XmlElement | undefined
  const root = client.fragment.get(0) as Y.XmlElement
  if (!block || !group || (group.length === 1 && group === root)) return false
  client.doc.transact(() => {
    const copy = block.clone()
    // An editor leaves no empty groups.
    if (group.length === 1) (group.parent as Y.XmlElement).delete(1)
    else group.delete(group.toArray().indexOf(block))
    root.insert(Math.min(to, root.length), [copy])
  })
  return true
}

/** The line between a client and the server. Keeps the order of the messages. */
export interface Line {
  /** Time that a message takes, in each direction. */
  ms: number
  /** From now on nothing arrives at the client, until `release`. */
  hold(): void
  release(): void
}

export function lineOf(client: Client, ms = 0): Line {
  type Listener = (event: string, ...rest: unknown[]) => boolean
  const socket = client.socket.webSocket as unknown as { emit: Listener; send(data: unknown): void }
  const emit = socket.emit.bind(socket)
  const send = socket.send.bind(socket)
  let held: (() => void)[] | null = null
  const line: Line = {
    ms,
    hold: () => {
      held ??= []
    },
    release: () => {
      const waiting = held ?? []
      held = null
      for (const arrive of waiting) arrive()
    },
  }
  socket.emit = (event, ...rest) => {
    if (event !== 'message') return emit(event, ...rest)
    const arrive = () => void emit(event, ...rest)
    const come = () => (held ? void held.push(arrive) : arrive())
    if (line.ms === 0) come()
    else setTimeout(come, line.ms)
    return true
  }
  socket.send = (data) => (line.ms === 0 ? send(data) : void setTimeout(() => send(data), line.ms))
  return line
}

export async function setup(app: TestApp, role: Role = 'edit') {
  const owner = await app.user('Owner')
  const space = await app.space({ [owner.id]: 'full' })
  return { owner, space, grant: (user: TestUser, r: Role = role) => grantSpace(app, space, user, r) }
}

export async function grantSpace(app: TestApp, spaceId: string, user: TestUser, role: Role): Promise<void> {
  await app.ctx.db
    .insertInto('grants')
    .values({ target_id: spaceId, subject_kind: 'user', subject_id: user.id, role })
    .onConflict((oc) => oc.columns(['target_id', 'subject_kind', 'subject_id']).doUpdateSet({ role }))
    .execute()
}

/** A request with an access token, like an agent. */
export async function agent<T = unknown>(
  app: TestApp,
  token: string,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const response = await app.http.inject({
    method,
    url: `/api/v1${path}`,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  })
  const json = response.headers['content-type']?.toString().includes('json')
  return { status: response.statusCode, body: (json ? response.json() : response.body) as T }
}

export interface ReadBlock {
  id: string
  checksum: string
  type: string
  markdown: string
  children: ReadBlock[]
}

export async function readBlocks(user: TestUser, pageId: string): Promise<ReadBlock[]> {
  const content = await user.ok('GET', `/pages/${pageId}/content?format=blocks`)
  return content.blocks
}

export const markdownOf = (blocks: ReadBlock[]): string[] => blocks.map((b) => b.markdown.trim())

// A hand-made Hocuspocus client, for tests that a modified browser cannot cheat. --------------------------------------

const varUint = (value: number): number[] => {
  const out: number[] = []
  while (value > 0x7f) {
    out.push((value & 0x7f) | 0x80)
    value >>>= 7
  }
  out.push(value)
  return out
}
const varBytes = (bytes: Uint8Array): number[] => [...varUint(bytes.length), ...bytes]
const varString = (text: string): number[] => varBytes(new TextEncoder().encode(text))

export const rawMessages = {
  auth: (doc: string, token: string) => new Uint8Array([...varString(doc), 2, 0, ...varString(token)]),
  syncStep1: (doc: string, stateVector: Uint8Array) =>
    new Uint8Array([...varString(doc), 0, 0, ...varBytes(stateVector)]),
  update: (doc: string, update: Uint8Array) => new Uint8Array([...varString(doc), 0, 2, ...varBytes(update)]),
  awareness: (doc: string, entries: { client: number; clock: number; state: unknown }[]) => {
    const body = [
      ...varUint(entries.length),
      ...entries.flatMap((e) => [...varUint(e.client), ...varUint(e.clock), ...varString(JSON.stringify(e.state))]),
    ]
    return new Uint8Array([...varString(doc), 1, ...varBytes(new Uint8Array(body))])
  },
}

export interface RawClient {
  ws: WebSocket
  received: Uint8Array[]
  closed: Promise<{ code: number; reason: string }>
  send(message: Uint8Array): void
}

export async function rawConnect(app: TestApp, headers: Record<string, string> = {}): Promise<RawClient> {
  const ws = new WebSocket(`${app.url.replace(/^http/, 'ws')}${COLLAB_PATH}`, { headers })
  const received: Uint8Array[] = []
  ws.on('message', (data: Buffer) => received.push(new Uint8Array(data)))
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })),
  )
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve())
    ws.on('error', reject)
  })
  return { ws, received, closed, send: (message) => ws.send(message) }
}
