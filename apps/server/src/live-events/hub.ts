import type { ClientEvent } from '@twigpage/schema/api'
import { sql } from 'kysely'
import type { Logger } from 'pino'
import { credentialsValid } from '../auth/sessions.ts'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import type { DomainEvent } from '../core/events.ts'
import { usersWithAccess } from '../permissions/index.ts'

export interface Connection {
  actor: Actor
  /** Writes raw text. Returns false if the client does not keep up. */
  write(text: string): void
  /** Bytes waiting for a slow client. */
  backlog(): number
  close(): void
}

export interface HubOptions {
  /** Open streams per person. */
  maxPerUser: number
  /** Events within this time are checked together, so that 200 people cost one query per page, not 200. */
  batchMs: number
  heartbeatMs: number
  /** Sessions and tokens are checked again at this interval, so that expired ones end their streams. */
  recheckMs: number
  /** A client with more unsent bytes is disconnected; it reloads everything when it comes back. */
  maxBacklogBytes: number
  /** Events are kept this long, and at most this many, for clients that were loading while they happened. */
  keepMs: number
  keepEvents: number
}

export const DEFAULT_OPTIONS: HubOptions = {
  maxPerUser: 20,
  batchMs: 25,
  heartbeatMs: 25_000,
  recheckMs: 60_000,
  maxBacklogBytes: 1024 * 1024,
  keepMs: 30_000,
  keepEvents: 500,
}

/** What an event needs to be seen: a page, a space, or nothing (it goes to everybody named in it). */
type Need =
  | { kind: 'page'; pageId: string; event: ClientEvent }
  | { kind: 'space'; spaceId: string; event: ClientEvent }
  | { kind: 'moved'; pageId: string; oldParentId: string | null; oldSpaceId: string; event: ClientEvent }
  | { kind: 'site'; siteId: string; event: ClientEvent }
  | { kind: 'users'; userIds: readonly string[] | null; event: ClientEvent }

/** Turns a domain event into what clients may learn. Events without a client meaning return null. */
export function translate(event: DomainEvent): Need | null {
  switch (event.type) {
    case 'page.created':
    case 'page.updated':
    case 'page.deleted':
    case 'page.restored': {
      const { pageId, spaceId, parentId } = event.data
      return { kind: 'page', pageId, event: { type: event.type, pageId, spaceId, parentId } }
    }
    case 'page.moved': {
      const { pageId, spaceId, parentId, oldSpaceId, oldParentId } = event.data
      return {
        kind: 'moved',
        pageId,
        oldParentId,
        oldSpaceId,
        event: { type: 'page.moved', pageId, spaceId, parentId, oldSpaceId, oldParentId },
      }
    }
    case 'properties.changed': {
      const { pageId, databaseId } = event.data
      return { kind: 'page', pageId, event: { type: 'properties.changed', pageId, databaseId } }
    }
    case 'database.changed':
      return {
        kind: 'page',
        pageId: event.data.databaseId,
        event: { type: 'database.changed', databaseId: event.data.databaseId },
      }
    case 'comment.created':
    case 'comment.updated':
    case 'comment.resolved':
      return { kind: 'page', pageId: event.data.pageId, event: { type: 'comments.changed', pageId: event.data.pageId } }
    case 'versions.changed':
      return { kind: 'page', pageId: event.data.pageId, event: { type: 'versions.changed', pageId: event.data.pageId } }
    case 'space.changed':
      return {
        kind: 'space',
        spaceId: event.data.spaceId,
        event: { type: 'space.changed', spaceId: event.data.spaceId },
      }
    case 'access.changed':
      return { kind: 'users', userIds: event.data.userIds, event: { type: 'access.changed' } }
    case 'notifications.changed':
      return { kind: 'users', userIds: event.data.userIds, event: { type: 'notifications.changed' } }
    case 'publish.finished':
      return {
        kind: 'site',
        siteId: event.data.siteId,
        event: { type: 'publishing.changed', siteId: event.data.siteId },
      }
    // Content goes through live editing; purged pages were in the trash and are gone for everybody.
    case 'page.content_changed':
    case 'page.purged':
      return null
  }
}

const message = (event: ClientEvent) => `data: ${JSON.stringify(event)}\n\n`

/** New pages at one place that are announced one by one. */
const SINGLE_PAGES = 20

/**
 * An import or a copy creates thousands of pages in one moment, and a client that gets a message for each would load
 * the same list again and again. Nobody has a new page on the screen yet, so one message for each place in the tree
 * tells as much as all of them. The access root is part of the place, because who may see a page depends on it.
 */
export function condense(needs: readonly Need[], rootOf: ReadonlyMap<string, string>): readonly Need[] {
  const places = new Map<string, string[]>()
  for (const need of needs) {
    if (need.kind !== 'page' || need.event.type !== 'page.created') continue
    const place = `${need.event.spaceId} ${need.event.parentId} ${rootOf.get(need.pageId)}`
    const pages = places.get(place)
    if (pages) pages.push(need.pageId)
    else places.set(place, [need.pageId])
  }
  const silent = new Set([...places.values()].flatMap((pages) => (pages.length > SINGLE_PAGES ? pages.slice(1) : [])))
  if (silent.size === 0) return needs
  return needs.filter((need) => need.kind !== 'page' || !silent.has(need.pageId))
}

/**
 * Keeps the open event streams and decides per event and person who may receive it, at the moment of sending. Events
 * are collected for a short time and checked together: one query per access root and batch, whatever the number of
 * people connected.
 */
export class Hub {
  readonly #ctx: Pick<AppContext, 'db' | 'config'>
  readonly #log: Logger
  readonly #options: HubOptions
  readonly #byUser = new Map<string, Set<Connection>>()
  #queue: DomainEvent[] = []
  #timer: NodeJS.Timeout | null = null
  #work: Promise<void> = Promise.resolve()
  #recent: { at: number; event: DomainEvent }[] = []
  /** `#recent` holds everything that happened after this time. */
  #completeSince = performance.now()
  readonly #intervals: NodeJS.Timeout[] = []

  constructor(ctx: Pick<AppContext, 'db' | 'config'>, log: Logger, options: Partial<HubOptions> = {}) {
    this.#ctx = ctx
    this.#log = log
    this.#options = { ...DEFAULT_OPTIONS, ...options }
    this.#intervals.push(
      setInterval(() => this.#broadcast(': ping\n\n'), this.#options.heartbeatMs).unref(),
      setInterval(() => void this.recheck(null), this.#options.recheckMs).unref(),
    )
  }

  count(userId: string): number {
    return this.#byUser.get(userId)?.size ?? 0
  }

  /** False if the person has too many streams open. */
  add(connection: Connection): boolean {
    const userId = connection.actor.userId!
    const set = this.#byUser.get(userId) ?? new Set()
    if (set.size >= this.#options.maxPerUser) return false
    set.add(connection)
    this.#byUser.set(userId, set)
    return true
  }

  remove(connection: Connection): void {
    const userId = connection.actor.userId!
    const set = this.#byUser.get(userId)
    if (!set?.delete(connection)) return
    if (set.size === 0) this.#byUser.delete(userId)
  }

  /**
   * Sends what happened in the last `ms` milliseconds to a stream that was just added: the client asked for its first
   * data before the stream was open, and nobody told it about changes in between.
   */
  catchUp(connection: Connection, ms: number): void {
    const from = performance.now() - ms
    const known = from > this.#completeSince
    const events = known ? this.#recent.filter(({ at }) => at >= from).map(({ event }) => event) : []
    if (known && events.length === 0) return
    this.#work = this.#work
      .then(() =>
        known ? this.#deliver(events, connection) : this.#send(connection, message({ type: 'events.missed' })),
      )
      .catch((error: unknown) => {
        this.#log.error({ err: error }, 'Sending earlier live events failed; ending the stream')
        this.#end(connection)
      })
  }

  #keep(event: DomainEvent): void {
    if (!translate(event)) return
    const now = performance.now()
    this.#recent.push({ at: now, event })
    let old = Math.max(0, this.#recent.length - this.#options.keepEvents)
    while (this.#recent[old]!.at < now - this.#options.keepMs) old++
    if (old === 0) return
    this.#completeSince = this.#recent[old - 1]!.at
    this.#recent.splice(0, old)
  }

  push(event: DomainEvent): void {
    this.#keep(event)
    if (this.#byUser.size === 0) return
    this.#queue.push(event)
    this.#timer ??= setTimeout(() => {
      this.#timer = null
      const batch = this.#queue
      this.#queue = []
      // One batch after the other, so that clients get events in the order they happened.
      this.#work = this.#work
        .then(() => this.#deliver(batch))
        .catch((error: unknown) => {
          // Nobody can say who missed what. A client whose stream ends loads everything again when it comes back.
          this.#log.error({ err: error }, 'Delivering live events failed; ending the streams')
          this.#endAll()
        })
    }, this.#options.batchMs)
  }

  /** Waits until queued events are delivered. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.#timer || this.#queue.length) {
      await new Promise((resolve) => setTimeout(resolve, this.#options.batchMs))
    }
    await this.#work
  }

  /** Ends streams whose session or token no longer works. Null: check everybody. */
  async recheck(userIds: readonly string[] | null): Promise<void> {
    const connections = (userIds ?? [...this.#byUser.keys()]).flatMap((id) => [...(this.#byUser.get(id) ?? [])])
    // Several tabs share a session: check each set of credentials once.
    const verdicts = new Map<string, Promise<boolean>>()
    for (const connection of connections) {
      const { actor } = connection
      const key = `${actor.userId}:${actor.sessionId}:${actor.tokenId}`
      if (!verdicts.has(key))
        verdicts.set(
          key,
          credentialsValid(this.#ctx, actor).catch((error: unknown) => {
            this.#log.warn({ err: error }, 'Checking an event stream failed')
            return true
          }),
        )
      if (!(await verdicts.get(key))) this.#end(connection)
    }
  }

  close(): void {
    for (const interval of this.#intervals) clearInterval(interval)
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = null
    this.#queue = []
    this.#endAll()
  }

  #endAll(): void {
    for (const set of [...this.#byUser.values()]) for (const connection of [...set]) this.#end(connection)
  }

  #end(connection: Connection): void {
    this.remove(connection)
    connection.close()
  }

  #send(connection: Connection, text: string): void {
    if (connection.backlog() > this.#options.maxBacklogBytes) {
      this.#log.info({ userId: connection.actor.userId }, 'Event stream too slow, closed')
      this.#end(connection)
      return
    }
    connection.write(text)
  }

  #broadcast(text: string): void {
    for (const set of [...this.#byUser.values()]) for (const connection of [...set]) this.#send(connection, text)
  }

  /** Sends the events to everybody who may know of them, or only to one stream. */
  async #deliver(batch: DomainEvent[], only?: Connection): Promise<void> {
    const needs = batch.map(translate).filter((need): need is Need => need !== null)
    const recheck = new Set<string>()
    for (const event of batch)
      if (event.type === 'access.changed') for (const id of event.data.userIds ?? []) recheck.add(id)
    // First end streams that lost their credentials, so that they do not receive anything of this batch.
    if (recheck.size) await this.recheck([...recheck])
    const streams = new Map(only ? [[only.actor.userId!, new Set([only])]] : this.#byUser)
    if (needs.length === 0 || streams.size === 0) return
    const connected = [...streams.keys()]
    const { db } = this.#ctx

    const pageIds = new Set<string>()
    const siteIds = new Set<string>()
    for (const need of needs) {
      if (need.kind === 'page' || need.kind === 'moved') pageIds.add(need.pageId)
      if (need.kind === 'moved' && need.oldParentId) pageIds.add(need.oldParentId)
      if (need.kind === 'site') siteIds.add(need.siteId)
    }
    const sites = siteIds.size
      ? await db
          .selectFrom('publish_sites')
          .select(['id', 'root_page_id'])
          .where('id', 'in', [...siteIds])
          .execute()
      : []
    const siteRoot = new Map(sites.map((site) => [site.id, site.root_page_id]))
    for (const site of sites) pageIds.add(site.root_page_id)
    const pages = pageIds.size
      ? await db
          .selectFrom('pages')
          .select(['id', 'access_root'])
          // As one value: a list of thousands would exceed the number of parameters.
          .where(sql<boolean>`id = any(${[...pageIds]}::uuid[])`)
          .execute()
      : []
    const rootOf = new Map(pages.map((page) => [page.id, page.access_root]))

    const viewers = new Map<string, Promise<Set<string>>>()
    const viewersOf = (root: string) => {
      let result = viewers.get(root)
      if (!result) {
        result = usersWithAccess(db, root, connected)
        viewers.set(root, result)
      }
      return result
    }
    const viewersOfSpace = async (spaceId: string): Promise<Set<string>> => {
      // People who may only see single pages of a space still show the space in their tree.
      const restricted = await db
        .selectFrom('pages')
        .select('id')
        .where('space_id', '=', spaceId)
        .where('restricted', '=', true)
        .where('deleted_at', 'is', null)
        .execute()
      const sets = await Promise.all([spaceId, ...restricted.map((page) => page.id)].map(viewersOf))
      return new Set(sets.flatMap((set) => [...set]))
    }

    const outgoing = new Map<string, Set<string>>()
    const send = (userIds: Iterable<string>, event: ClientEvent) => {
      const text = message(event)
      for (const userId of userIds) {
        const texts = outgoing.get(userId) ?? new Set()
        // Many saves of the same page in one batch need only one message.
        texts.add(text)
        outgoing.set(userId, texts)
      }
    }
    const accessChanged: ClientEvent = { type: 'access.changed' }

    for (const need of condense(needs, rootOf)) {
      switch (need.kind) {
        case 'users':
          send(need.userIds ? need.userIds.filter((id) => streams.has(id)) : connected, need.event)
          break
        case 'page': {
          const root = rootOf.get(need.pageId)
          if (root) send(await viewersOf(root), need.event)
          break
        }
        case 'site': {
          const page = siteRoot.get(need.siteId)
          const root = page && rootOf.get(page)
          if (root) send(await viewersOf(root), need.event)
          break
        }
        case 'space':
          send(await viewersOfSpace(need.spaceId), need.event)
          break
        case 'moved': {
          const root = rootOf.get(need.pageId)
          const now = root ? await viewersOf(root) : new Set<string>()
          send(now, need.event)
          // Who saw the old place but cannot see the page now only learns that access changed, nothing about the page.
          const oldRoot = need.oldParentId ? rootOf.get(need.oldParentId) : need.oldSpaceId
          if (oldRoot)
            send(
              [...(await viewersOf(oldRoot))].filter((id) => !now.has(id)),
              accessChanged,
            )
          break
        }
      }
    }
    for (const [userId, texts] of outgoing)
      for (const connection of [...(this.#byUser.get(userId) ?? [])])
        if (!only || connection === only) this.#send(connection, [...texts].join(''))
  }
}
