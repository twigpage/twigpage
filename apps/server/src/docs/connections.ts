import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Connection, Document, Extension } from '@hocuspocus/server'
import { type Role, roleAtLeast } from '@twigpage/schema/api'
import {
  COLLAB_PATH,
  COLLAB_REASONS,
  MAX_DOC_DEPTH,
  parseCollabToken,
  SAVED_MESSAGE,
  SCHEMA_VERSION,
} from '@twigpage/schema/editor'
import { type WebSocket, WebSocketServer } from 'ws'
import { actorForUser, authenticateSession, authenticateToken, SESSION_COOKIE } from '../auth/sessions.ts'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { pageAccess } from '../permissions/index.ts'
import { isTooDeep } from './depth.ts'
import { type Browsers, type LiveContext, type LiveDocs, refusal } from './live.ts'

/**
 * WebSocket connections of editors: authentication, read-only mode, presence, and reaction to permission changes.
 *
 * Permission changes: affected connections are checked again at once. While the check runs, their incoming messages
 * wait and outgoing messages are held back; a connection that lost access is closed before anything else happens, so
 * nothing is read or written after the withdrawal.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const PING_MS = 30_000
/** Credentials (sessions, tokens) are checked again at this interval, in case an ending was not announced. */
const REVALIDATE_MS = 10_000
/**
 * Presence limits per connection. A browser tab has one awareness client with a name, a colour and a cursor; without
 * limits any connection, read-only ones included, could make every editor of the page receive megabytes.
 */
const MAX_AWARENESS_CLIENTS = 4
const MAX_AWARENESS_BYTES = 4096

/** One editor connection to one page. */
export interface LiveConn {
  pageId: string
  actor: Actor
  role: Role
  writable: boolean
  socket: GatedSocket
  connection: Connection | null
  /** Set while permissions are checked again; incoming messages wait for it. */
  gate: Promise<void> | null
  revoked: string | null
  /** Value of the permission-change counter when access was last checked. */
  checkedAt: number
}

interface ConnContext extends LiveContext {
  socket: GatedSocket
  sessionToken: string | null
  live?: LiveConn
}

/** Reads the document name at the start of a Hocuspocus message. */
function addressOf(message: Uint8Array): string | null {
  let length = 0
  let shift = 0
  let index = 0
  for (;;) {
    const byte = message[index++]
    if (byte === undefined) return null
    length |= (byte & 0x7f) << shift
    if (byte < 0x80) break
    shift += 7
    if (shift > 28) return null
  }
  const name = Buffer.from(message.buffer, message.byteOffset + index, Math.min(length, message.length - index))
  const text = name.toString('utf8')
  const separator = text.indexOf('\0')
  return separator === -1 ? text : text.slice(0, separator)
}

/**
 * Document changes in a message: `state` is all that the server lacks (step 2 of a sync), `step` is a change just made,
 * null for other messages. Message type after the address: Sync = 0 with sub type 1 (step 2) or 2 (update).
 */
function changesIn(message: Uint8Array): 'state' | 'step' | null {
  let index = 0
  let length = 0
  let shift = 0
  for (;;) {
    const byte = message[index++]
    if (byte === undefined) return null
    length |= (byte & 0x7f) << shift
    if (byte < 0x80) break
    shift += 7
  }
  index += length
  const type = message[index]
  const sub = message[index + 1]
  if (type !== 0 && type !== 4) return null
  return sub === 1 ? 'state' : sub === 2 ? 'step' : null
}

/** The Yjs update a sync message (step 2 or update) carries, or null for other messages. */
export function syncUpdateOf(message: Uint8Array): Uint8Array | null {
  let index = 0
  const readVarUint = (): number | null => {
    let value = 0
    let shift = 0
    for (;;) {
      const byte = message[index++]
      if (byte === undefined || shift > 28) return null
      value += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) return value
      shift += 7
    }
  }
  const nameLength = readVarUint()
  if (nameLength === null) return null
  index += nameLength
  const type = readVarUint()
  const sub = readVarUint()
  if ((type !== 0 && type !== 4) || (sub !== 1 && sub !== 2)) return null
  const length = readVarUint()
  if (length === null || index + length > message.length) return null
  return message.subarray(index, index + length)
}

/** The socket handed to Hocuspocus. Can hold back outgoing messages while permissions are checked. */
export class GatedSocket {
  readonly ws: WebSocket
  readonly lives = new Set<LiveConn>()
  #holds = 0
  #queue: Uint8Array[] = []

  constructor(ws: WebSocket) {
    this.ws = ws
  }

  get readyState(): number {
    return this.ws.readyState
  }

  send(data: Uint8Array): void {
    if (this.#holds > 0) this.#queue.push(data)
    else this.ws.send(data)
  }

  /** Sends what is held (dropped documents are gone already), then closes. */
  close(code?: number, reason?: string): void {
    const queue = this.#queue
    this.#queue = []
    for (const message of queue) if (this.ws.readyState === this.ws.OPEN) this.ws.send(message)
    this.ws.close(code, reason)
  }

  hold(): () => void {
    this.#holds += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.#holds -= 1
      if (this.#holds > 0) return
      const queue = this.#queue
      this.#queue = []
      for (const message of queue) if (this.ws.readyState === this.ws.OPEN) this.ws.send(message)
    }
  }

  /** Throws away held messages for a document. */
  drop(documentName: string): void {
    this.#queue = this.#queue.filter((message) => addressOf(message) !== documentName)
  }
}

const sessionFromCookie = (header: string | undefined): string | null => {
  for (const part of (header ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=')
    if (name === SESSION_COOKIE) {
      try {
        return decodeURIComponent(value.join('='))
      } catch {
        return null
      }
    }
  }
  return null
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export class Connections implements Browsers {
  readonly #ctx: AppContext
  #docs: LiveDocs | null = null
  readonly #lives = new Set<LiveConn>()
  readonly #owners = new WeakMap<Document, Map<number, LiveConn>>()
  readonly #sockets = new Set<WebSocket>()
  #wss: WebSocketServer | null = null
  #timer: NodeJS.Timeout | null = null
  #closing = false
  /**
   * Counts permission changes. A connection is set up in steps (authenticate, load the document, answer the first
   * messages, `connected`); a change during these steps cannot find it in `#lives`, so it checks again by itself.
   */
  #changes = 0

  constructor(ctx: AppContext) {
    this.#ctx = ctx
  }

  bind(docs: LiveDocs): void {
    this.#docs = docs
  }

  get #live(): LiveDocs {
    return this.#docs!
  }

  /** Number of open editor connections, for tests and health checks. */
  get count(): number {
    return this.#lives.size
  }

  connectionsTo(pageId: string): LiveConn[] {
    return [...this.#lives].filter((live) => live.pageId === pageId)
  }

  connectionOf(document: Document, client: number): Connection | null {
    return this.#owners.get(document)?.get(client)?.connection ?? null
  }

  /** Whether somebody has the page open and may type in it. */
  isEdited(pageId: string): boolean {
    return this.connectionsTo(pageId.toLowerCase()).some((live) => live.writable)
  }

  // WebSocket -----------------------------------------------------------------------------------------------------------

  attach(server: Server): void {
    this.#wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.#ctx.config.MAX_DOCUMENT_MB * 1024 * 1024 + 64 * 1024,
    })
    const origin = new URL(this.#ctx.config.PUBLIC_URL).origin
    server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname
      if (path !== COLLAB_PATH) {
        // Other modules may handle their own upgrades; without any, nobody would answer.
        if (server.listenerCount('upgrade') === 1) socket.destroy()
        return
      }
      const refuse = (status: string) => {
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      }
      if (request.headers.origin !== undefined && request.headers.origin !== origin) return refuse('403 Forbidden')
      if (this.#closing) return refuse('503 Service Unavailable')
      this.#wss!.handleUpgrade(request, socket, head, (ws) => this.#accept(ws, request))
    })
    this.#timer = setInterval(() => {
      void this.revalidate().catch((error: unknown) =>
        this.#ctx.log.error({ err: error }, 'Checking editor credentials failed'),
      )
    }, REVALIDATE_MS)
    this.#timer.unref()
  }

  #accept(ws: WebSocket, request: IncomingMessage): void {
    const socket = new GatedSocket(ws)
    const context: ConnContext = { socket, sessionToken: sessionFromCookie(request.headers.cookie) }
    const client = this.#live.hocuspocus.handleConnection(
      socket,
      new Request(`http://localhost${request.url ?? COLLAB_PATH}`),
      context,
    )
    this.#sockets.add(ws)
    const ping = setInterval(() => ws.ping(), PING_MS)
    ping.unref()
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)
      client.handleMessage(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    })
    ws.on('pong', () => client.touch())
    ws.on('error', (error) => this.#ctx.log.debug({ err: error }, 'WebSocket error'))
    ws.on('close', (code, reason) => {
      clearInterval(ping)
      this.#sockets.delete(ws)
      client.handleClose({ code, reason: reason.toString() })
    })
  }

  /** Stops taking connections and closes the open ones. */
  close(): void {
    this.#closing = true
    if (this.#timer) clearInterval(this.#timer)
    for (const ws of this.#sockets) ws.close(1001, 'server-shutdown')
  }

  /** Ends sockets that did not close within the grace period. */
  terminate(): void {
    for (const ws of this.#sockets) ws.terminate()
    this.#wss?.close()
  }

  // Hocuspocus hooks ----------------------------------------------------------------------------------------------------

  extension(): Extension {
    return {
      extensionName: 'twigpage-connections',
      onAuthenticate: async ({ token, documentName, context, connectionConfig }) => {
        const own = context as ConnContext
        // Before reading permissions: a change that commits after this point is caught up before the first message.
        const checkedAt = this.#changes
        const parsed = parseCollabToken(token)
        if (!parsed) throw refusal(COLLAB_REASONS.unauthenticated)
        if (parsed.schemaVersion !== SCHEMA_VERSION) throw refusal(COLLAB_REASONS.schemaVersion)
        // A failed read (database away) is no answer about access: the browser must try again later, not give up.
        const reading = async <T>(read: () => Promise<T>): Promise<T> => {
          try {
            return await read()
          } catch (error) {
            this.#ctx.log.error({ err: error, pageId: documentName }, 'Checking editor credentials failed')
            throw refusal(COLLAB_REASONS.unavailable)
          }
        }
        const { token: apiToken } = parsed
        const session = own.sessionToken
        const auth = apiToken
          ? await reading(() => authenticateToken(this.#ctx, apiToken))
          : session
            ? await reading(() => authenticateSession(this.#ctx, session))
            : null
        if (!auth) throw refusal(COLLAB_REASONS.unauthenticated)
        if (!UUID.test(documentName)) throw refusal(COLLAB_REASONS.noAccess)
        const access = await reading(() => pageAccess(this.#ctx.db, auth.actor, documentName))
        if (!access) throw refusal(COLLAB_REASONS.noAccess)
        const writable = roleAtLeast(access.role, 'edit') && !this.#live.isFull(this.#live.open(documentName))
        connectionConfig.readOnly = !writable
        const live: LiveConn = {
          pageId: documentName,
          actor: auth.actor,
          role: access.role,
          writable,
          socket: own.socket,
          connection: null,
          gate: null,
          revoked: null,
          checkedAt,
        }
        return { live, actor: auth.actor }
      },
      connected: async ({ connection, context }) => {
        const live = (context as ConnContext).live!
        live.connection = connection
        await this.#catchUp(live)
        if (live.revoked) {
          connection.close({ code: 4403, reason: live.revoked })
          if (live.socket.lives.size === 0) live.socket.close(4403, live.revoked)
          return
        }
        // The document may have reached its limit while this connection was being set up.
        if (this.#live.isFull(connection.document)) connection.readOnly = true
        this.#lives.add(live)
        live.socket.lives.add(live)
      },
      onDisconnect: async ({ context, document }) => {
        const live = (context as ConnContext).live
        if (!live) return
        this.#lives.delete(live)
        live.socket.lives.delete(live)
        const owners = this.#owners.get(document)
        if (owners) for (const [client, owner] of owners) if (owner === live) owners.delete(client)
      },
      beforeHandleMessage: async ({ connection, update, document }) => {
        const live = (connection.context as ConnContext).live
        if (!live) return
        await this.#catchUp(live)
        if (live.gate) await live.gate
        if (live.revoked) throw refusal(live.revoked)
        const changes = changesIn(update)
        if (connection.readOnly || !changes) return
        if (this.#live.isFull(document, update.length)) {
          connection.readOnly = true
          throw refusal(COLLAB_REASONS.tooLarge)
        }
        const payload = syncUpdateOf(update)
        // Before anything of it reaches the page: merging or reading a much deeper tree overflows the stack. Nothing
        // the editor makes is this deep; the browser tells its person that the change was not saved.
        if (payload && isTooDeep(document, payload, MAX_DOC_DEPTH)) {
          this.#ctx.log.warn({ pageId: live.pageId }, 'Refused an update that nests elements too deeply')
          throw refusal(COLLAB_REASONS.tooDeep)
        }
        let lost: boolean
        try {
          lost = payload !== null && (await this.#live.lostHistory(document, payload))
        } catch (error) {
          this.#ctx.log.error({ err: error, pageId: live.pageId }, 'Checking a document update failed')
          throw refusal(COLLAB_REASONS.unavailable)
        }
        if (lost) {
          // Nothing of this browser's state is merged: it holds saves the restored database does not have.
          this.#ctx.log.warn({ pageId: live.pageId }, 'Refused a browser state newer than the stored document')
          throw refusal(COLLAB_REASONS.restored)
        }
        // Hocuspocus applies it once more, which changes nothing, and acknowledges it.
        if (payload) this.#live.receive(document, connection, payload, changes === 'step')
      },
      afterHandleMessage: async ({ connection, update, document }) => {
        // The answer to the browser's sync, or a change that changed nothing: if all it sent is stored, it hears so
        // now, after the acknowledgement of this message (see SAVED_MESSAGE); otherwise after the next store.
        if (syncUpdateOf(update) !== null && this.#live.allStored(document, connection))
          connection.sendStateless(SAVED_MESSAGE)
      },
      beforeHandleAwareness: async ({ connection, states, removedClients, document }) => {
        const live = (connection?.context as ConnContext | undefined)?.live
        if (!live) return
        let owners = this.#owners.get(document)
        if (!owners) {
          owners = new Map()
          this.#owners.set(document, owners)
        }
        let owned = 0
        for (const owner of owners.values()) if (owner === live) owned += 1
        for (const [client, state] of states) {
          const owner = owners.get(client)
          // Nobody may speak for another connection's client.
          if (owner && owner !== live && this.#lives.has(owner)) {
            states.delete(client)
            continue
          }
          if (owner !== live && owned >= MAX_AWARENESS_CLIENTS) {
            states.delete(client)
            continue
          }
          if (JSON.stringify(state).length > MAX_AWARENESS_BYTES) {
            states.delete(client)
            continue
          }
          if (owner !== live) owned += 1
          owners.set(client, live)
          const user = isObject(state['user']) ? state['user'] : {}
          const color =
            typeof user['color'] === 'string' && /^#[0-9a-f]{3,8}$/i.test(user['color']) ? user['color'] : null
          state['user'] = {
            id: live.actor.userId,
            name: live.actor.name,
            agent: live.actor.agent,
            ...(color ? { color } : {}),
          }
        }
        for (const client of removedClients) {
          const owner = owners.get(client)
          if (owner && owner !== live) removedClients.delete(client)
          else owners.delete(client)
        }
      },
    }
  }

  // Permission changes --------------------------------------------------------------------------------------------------

  /**
   * Checks the matching connections again. Each one is held (incoming and outgoing) until its check is done, and closed
   * if its access is gone or its mode changes. A failed check closes the connection too.
   */
  async recheck(match: (live: LiveConn) => boolean): Promise<void> {
    this.#changes += 1
    const changes = this.#changes
    const targets = [...this.#lives].filter(match)
    for (const live of targets) live.checkedAt = changes
    if (targets.length === 0) return
    const releases = targets.map((live) => this.#hold(live))
    await Promise.all(
      targets.map(async (live, index) => {
        try {
          const verdict = await this.#verdict(live)
          if (verdict.revoke) this.#revoke(live, verdict.revoke)
        } catch (error) {
          this.#ctx.log.error({ err: error, pageId: live.pageId }, 'Checking an editor connection failed')
          this.#revoke(live, COLLAB_REASONS.unavailable)
        } finally {
          releases[index]!()
        }
      }),
    )
  }

  /** Closes all connections to the pages at once, for example after deletion. */
  closePages(pageIds: readonly string[], reason: string): void {
    this.#changes += 1
    const pages = new Set(pageIds)
    for (const live of [...this.#lives]) {
      if (!pages.has(live.pageId)) continue
      const release = this.#hold(live)
      this.#revoke(live, reason)
      release()
    }
  }

  /**
   * Checks a connection that was still being set up during a permission change. Runs before its messages are handled,
   * so that nothing is read or written after the change.
   */
  async #catchUp(live: LiveConn): Promise<void> {
    if (live.checkedAt === this.#changes || live.revoked) return
    live.checkedAt = this.#changes
    const release = this.#hold(live)
    try {
      const verdict = await this.#verdict(live)
      if (verdict.revoke) this.#revoke(live, verdict.revoke)
    } catch (error) {
      this.#ctx.log.error({ err: error, pageId: live.pageId }, 'Checking an editor connection failed')
      this.#revoke(live, COLLAB_REASONS.unavailable)
    } finally {
      release()
    }
  }

  #hold(live: LiveConn): () => void {
    const releaseSocket = live.socket.hold()
    let open!: () => void
    live.gate = new Promise<void>((resolve) => {
      open = resolve
    })
    return () => {
      live.gate = null
      open()
      releaseSocket()
    }
  }

  async #verdict(live: LiveConn): Promise<{ revoke: string | null }> {
    if (!(await this.#credentialsValid([live])).has(live)) return { revoke: COLLAB_REASONS.noAccess }
    const base = await actorForUser(this.#ctx.db, live.actor.userId!)
    if (!base) return { revoke: COLLAB_REASONS.noAccess }
    const actor: Actor = {
      ...base,
      agent: live.actor.agent,
      scope: live.actor.scope,
      sessionId: live.actor.sessionId,
      tokenId: live.actor.tokenId,
    }
    const access = await pageAccess(this.#ctx.db, actor, live.pageId)
    if (!access) return { revoke: COLLAB_REASONS.noAccess }
    live.actor = actor
    live.role = access.role
    if (live.connection) (live.connection.context as ConnContext).actor = actor
    // A changed mode needs a new connection: the provider learns read-only only when it connects.
    const writable = roleAtLeast(access.role, 'edit') && !this.#live.isFull(this.#live.open(live.pageId))
    if (writable !== live.writable) return { revoke: COLLAB_REASONS.accessChanged }
    return { revoke: null }
  }

  /** Connections whose session or token is still valid. */
  async #credentialsValid(lives: readonly LiveConn[]): Promise<Set<LiveConn>> {
    const sessionIds = lives.flatMap((live) => (live.actor.sessionId ? [live.actor.sessionId] : []))
    const tokenIds = lives.flatMap((live) => (live.actor.tokenId ? [live.actor.tokenId] : []))
    const now = new Date()
    const idle = new Date(now.getTime() - this.#ctx.config.SESSION_IDLE_DAYS * 86_400_000)
    const sessions =
      sessionIds.length === 0
        ? []
        : await this.#ctx.db
            .selectFrom('sessions')
            .innerJoin('users', 'users.id', 'sessions.user_id')
            .select('sessions.id')
            .where('sessions.id', 'in', sessionIds)
            .where('sessions.expires_at', '>', now)
            .where('sessions.last_seen_at', '>', idle)
            .where('users.disabled_at', 'is', null)
            .execute()
    const tokens =
      tokenIds.length === 0
        ? []
        : await this.#ctx.db
            .selectFrom('api_tokens')
            .innerJoin('users', 'users.id', 'api_tokens.user_id')
            .select('api_tokens.id')
            .where('api_tokens.id', 'in', tokenIds)
            .where('api_tokens.expires_at', '>', now)
            .where('api_tokens.revoked_at', 'is', null)
            .where('users.disabled_at', 'is', null)
            .execute()
    const valid = new Set([...sessions.map((row) => row.id), ...tokens.map((row) => row.id)])
    return new Set(
      lives.filter((live) => {
        const id = live.actor.sessionId ?? live.actor.tokenId
        return id !== null && valid.has(id)
      }),
    )
  }

  /** Closes connections whose session or token has ended or whose account was disabled. */
  async revalidate(): Promise<void> {
    const lives = [...this.#lives]
    if (lives.length === 0) return
    const valid = await this.#credentialsValid(lives)
    const ended = new Set(lives.filter((live) => !valid.has(live)))
    if (ended.size > 0) await this.recheck((live) => ended.has(live))
  }

  #revoke(live: LiveConn, reason: string): void {
    if (live.revoked) return
    live.revoked = reason
    this.#lives.delete(live)
    live.socket.lives.delete(live)
    const connection = live.connection
    live.socket.drop(live.pageId)
    if (connection) {
      connection.readOnly = true
      connection.close({ code: 4403, reason })
    }
    // A provider only connects again (and learns its new mode or the refusal) after the socket closed.
    if (live.socket.lives.size === 0) live.socket.close(4403, reason)
  }
}
