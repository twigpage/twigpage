import type { Mark } from './ledger.ts'

/** What was done besides page text: pages in the tree, comments, property values, files. Filled while the run goes on. */

/** One attempt to set a value that others may set as well. */
export interface Write<T> {
  value: T
  by: string
  sentAt: number
  /** When the answer arrived, or when it was clear that none would come. */
  endedAt: number | null
  state: 'sending' | 'acked' | 'refused' | 'unknown'
}

export class Writes<T> {
  readonly list: Write<T>[] = []
  /** The value before anybody wrote. It may still be there as long as no write was acknowledged. */
  readonly initial: T | undefined
  constructor(initial?: T) {
    this.initial = initial
  }
  begin(by: string, value: T): Write<T> {
    const write: Write<T> = { value, by, sentAt: Date.now(), endedAt: null, state: 'sending' }
    this.list.push(write)
    return write
  }
  /** Values that may be the current one: every write that no later acknowledged write has replaced for sure. */
  possible(): T[] {
    const done = this.list.filter((write) => write.state !== 'refused')
    const values = done
      .filter((write) => {
        const end = write.endedAt
        return end === null || !done.some((other) => other.state === 'acked' && other.sentAt > end)
      })
      .map((write) => write.value)
    const replaced = done.some((write) => write.state === 'acked')
    return replaced || this.initial === undefined ? values : [this.initial, ...values]
  }
}

export function end<T>(write: Write<T>, state: Write<T>['state']): void {
  write.state = state
  write.endedAt = Date.now()
}

export interface TreePage {
  id: string
  by: string
  byUserId: string
  agent: boolean
  createdAt: number
  /** Mark in its content, if it has some. */
  contentMark: string | null
  /** Made to be deleted: nobody else moves something into it. */
  temporary: boolean
  parents: Writes<string>
  titles: Writes<string>
  /** Deleted and restored by its creator only. */
  deleted: Writes<boolean>
}

export interface CommentRecord {
  mark: string
  pageId: string
  threadId: string
  byUserId: string
  agent: boolean
  isReply: boolean
  /** People named in it, who must get a notification. */
  mentions: string[]
  at: number
}

/** Somebody was entered in a person property: she must hear of it. */
export interface Assignment {
  rowId: string
  personId: string
  at: number
}

export interface FileRecord {
  id: string
  name: string
  pageId: string
  by: string
  sha256: string
}

export interface Violation {
  at: number
  what: string
  detail: string
}

/** What a property of a new row holds. Tags are kept one by one, see `Records.properties`. */
export const emptyValue = (name: string): unknown => (name === 'Done' || name.startsWith('Tags/') ? false : null)

export class Records {
  readonly pages = new Map<string, TreePage>()
  readonly comments: CommentRecord[] = []
  readonly resolved = new Map<string, Writes<boolean>>()
  /** `<row id>/<property name>`; sets keep one entry per option: `<row id>/Tags/<option>`. */
  readonly properties = new Map<string, Writes<unknown>>()
  /** Check boxes: `<page id>/<block id>`. */
  readonly checks = new Map<string, Writes<boolean>>()
  /** Letters people typed into the shared paragraph: `<page id>/<letter>` -> how many stayed. */
  readonly letters = new Map<string, number>()
  readonly files: FileRecord[] = []
  readonly assignments: Assignment[] = []
  /** What somebody without the right to do so tried, and the answer. */
  readonly refusals: { who: string; what: string; status: number | string }[] = []
  /** Agents that changed a page, or may have, also without a text of their own (a move): `<page id>/<name>`. */
  readonly editors = new Set<string>()
  /** Texts of people that the restore of the whole page took away before they were confirmed. */
  readonly restoredAway: Mark[] = []
  /** Blocks made by agents: every checksum the server gave for them, the newest last. */
  readonly agentBlocks = new Map<string, { pageId: string; kind: string; checksums: string[] }>()
  /** Who did what and when, to find out afterwards how something came about. */
  readonly events: { at: number; who: string; what: string; detail: unknown }[] = []
  /** Rules broken while the run went on. The checks at the end add theirs. */
  readonly violations: Violation[] = []

  /** A page that was created for sure. */
  addPage(
    page: Omit<TreePage, 'createdAt' | 'parents' | 'titles' | 'deleted'> & { parentId: string; title: string },
  ): TreePage {
    const { parentId, title, ...facts } = page
    const entry: TreePage = {
      ...facts,
      createdAt: Date.now(),
      parents: new Writes<string>(),
      titles: new Writes<string>(),
      deleted: new Writes<boolean>(false),
    }
    end(entry.parents.begin(page.by, parentId), 'acked')
    end(entry.titles.begin(page.by, title), 'acked')
    this.pages.set(page.id, entry)
    return entry
  }

  event(who: string, what: string, detail: unknown = null): void {
    this.events.push({ at: Date.now(), who, what, detail })
  }

  violation(what: string, detail: string): void {
    this.violations.push({ at: Date.now(), what, detail })
    console.log(`  !! ${what}: ${detail.slice(0, 300)}`)
  }

  writes<T>(map: Map<string, Writes<T>>, key: string, initial: T): Writes<T> {
    let writes = map.get(key)
    if (!writes) {
      writes = new Writes<T>(initial)
      map.set(key, writes)
    }
    return writes
  }
}
