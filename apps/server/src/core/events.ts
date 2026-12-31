import type { Logger } from 'pino'
import type { Actor } from './actor.ts'

/**
 * Domain events. They are written to the table `events` in the transaction that causes them and handed to listeners in
 * this process after the commit. Consumers that must not miss anything (webhooks, publishing) read the table with their
 * own cursor and use the live event only as a wake-up call.
 */
export interface DomainEvents {
  'space.changed': { spaceId: string }
  'page.created': { pageId: string; spaceId: string; parentId: string | null; databaseId: string | null }
  /** Title, icon, cover or other settings of the page. */
  'page.updated': { pageId: string; spaceId: string; parentId: string | null; fields: string[] }
  'page.moved': {
    pageId: string
    spaceId: string
    parentId: string | null
    oldSpaceId: string
    oldParentId: string | null
  }
  /** One event for the page that was deleted, not for those below it. */
  'page.deleted': { pageId: string; spaceId: string; parentId: string | null; pageIds: string[] }
  'page.restored': { pageId: string; spaceId: string; parentId: string | null; pageIds: string[] }
  'page.purged': { pageIds: string[] }
  'page.content_changed': { pageId: string; spaceId: string; revision: number }
  'properties.changed': { pageId: string; databaseId: string; fields: string[] }
  /** Properties, views or templates of a database. */
  'database.changed': { databaseId: string }
  'comment.created': { pageId: string; threadId: string; commentId: string }
  'comment.updated': { pageId: string; threadId: string; commentId: string }
  'comment.resolved': { pageId: string; threadId: string; resolved: boolean }
  /** Grants, groups or account states. `userIds` null = may concern anybody. */
  'access.changed': { targetIds: string[]; userIds: string[] | null }
  'versions.changed': { pageId: string }
  /** `created`: those of them who got a new notification, which may become an email. */
  'notifications.changed': { userIds: string[]; created?: string[] }
  'publish.finished': { siteId: string; runId: string; succeeded: boolean }
}

/**
 * Part of what the error of a publish run says (`publish_runs.error`; `publish.finished` announces the run) when the
 * run should have emptied the site and could not. Such a run is always repeated, and notifications tell it apart by
 * this text, also in errors stored long ago: keep it as it is.
 */
export const STILL_ONLINE = 'Files are still online although they should not be'

export type EventType = keyof DomainEvents
export type DomainEvent<T extends EventType = EventType> = {
  [K in T]: { type: K; data: DomainEvents[K]; actor: Actor; at: Date; seq: number | null }
}[T]

/** Kept only in memory: nobody needs them after a restart. */
export const TRANSIENT: ReadonlySet<EventType> = new Set(['versions.changed', 'notifications.changed'])

type Listener<T extends EventType> = (event: DomainEvent<T>) => void | Promise<void>

/** One process today. With several, this class is the place to add a shared channel. */
export class EventBus {
  readonly #listeners = new Map<EventType, Set<Listener<never>>>()
  readonly #any = new Set<Listener<EventType>>()
  readonly #log: Logger
  #running = new Set<Promise<void>>()

  constructor(log: Logger) {
    this.#log = log
  }

  on<T extends EventType>(type: T | T[], listener: Listener<T>): () => void {
    const types = Array.isArray(type) ? type : [type]
    for (const name of types) {
      const set = this.#listeners.get(name) ?? new Set()
      set.add(listener as Listener<never>)
      this.#listeners.set(name, set)
    }
    return () => {
      for (const name of types) this.#listeners.get(name)?.delete(listener as Listener<never>)
    }
  }

  onAny(listener: Listener<EventType>): () => void {
    this.#any.add(listener)
    return () => this.#any.delete(listener)
  }

  /** Listeners run independently: an error in one is logged and does not reach the caller or other listeners. */
  publish(event: DomainEvent): void {
    for (const listener of [...(this.#listeners.get(event.type) ?? []), ...this.#any]) {
      const run = (async () => (listener as Listener<EventType>)(event))()
        .catch((error: unknown) => this.#log.error({ err: error, event: event.type }, 'Event listener failed'))
        .finally(() => this.#running.delete(run))
      this.#running.add(run)
    }
  }

  /** Waits until all listeners are done, also those started meanwhile. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.all(this.#running)
  }
}
