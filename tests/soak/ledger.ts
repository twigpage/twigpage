import { countOf } from './util.ts'

/**
 * The test's own record of what must be in the wiki at the end. Every change leaves a mark: a word that occurs nowhere
 * else. A mark is `confirmed` when the product said so: an agent got a success answer, or the browser showed "Saved"
 * while the mark was on the page. `unknown` means the answer was lost; such a mark may be there or not, but never
 * twice.
 */

export type MarkState = 'sending' | 'confirmed' | 'refused' | 'unknown'
export interface Removal {
  by: string
  at: number
  state: 'sending' | 'confirmed'
  confirmedAt: number | null
}
export interface Mark {
  text: string
  by: string
  channel: 'agent' | 'browser' | 'rest'
  pageId: string
  at: number
  state: MarkState
  confirmedAt: number | null
  /** Attempts to remove it on purpose, by somebody who had seen it. Several may try at once; only one can succeed. */
  removals: Removal[]
  note: string
}

/** Note of words typed without a break while the app is killed, in a tab that is closed then. */
export const TYPED_UNTIL_KILL = 'typed until the kill, tab closed then'

export const MARK = /Q[a-z]\d{5}z/g
export const marksIn = (text: string): string[] => text.match(MARK) ?? []

export class Ledger {
  readonly marks = new Map<string, Mark>()
  readonly #next = new Map<string, number>()
  readonly #letters = new Map<string, string>()

  /** A new mark. Each writer has an own letter, so a mark tells who wrote it. */
  create(by: string, channel: Mark['channel'], pageId: string, note = ''): Mark {
    let letter = this.#letters.get(by)
    if (!letter) {
      letter = String.fromCharCode(97 + this.#letters.size)
      if (letter > 'z') throw new Error('More than 26 writers')
      this.#letters.set(by, letter)
    }
    const number = this.#next.get(by) ?? 1
    this.#next.set(by, number + 1)
    const mark: Mark = {
      text: `Q${letter}${String(number).padStart(5, '0')}z`,
      by,
      channel,
      pageId,
      at: Date.now(),
      state: 'sending',
      confirmedAt: null,
      removals: [],
      note,
    }
    this.marks.set(mark.text, mark)
    return mark
  }

  get(text: string): Mark | undefined {
    return this.marks.get(text)
  }

  confirm(...marks: Mark[]): void {
    for (const mark of marks) {
      if (mark.state === 'confirmed') continue
      mark.state = 'confirmed'
      mark.confirmedAt = Date.now()
    }
  }

  /** Starts a removal of every mark in `text` except those in `keep`. End it with `settle` or `cancel`. */
  removing(by: string, text: string, keep = '') {
    const removal: Removal = { by, at: Date.now(), state: 'sending', confirmedAt: null }
    const marks = marksIn(text)
      .filter((mark) => !keep.includes(mark))
      .map((mark) => this.marks.get(mark))
      .filter((mark) => mark !== undefined)
    for (const mark of marks) mark.removals.push(removal)
    return {
      marks,
      settle: () => {
        removal.state = 'confirmed'
        removal.confirmedAt = Date.now()
      },
      cancel: () => {
        for (const mark of marks) mark.removals = mark.removals.filter((other) => other !== removal)
      },
    }
  }

  /** Confirmed marks of a page that nobody has removed or tries to remove. */
  standing(pageId: string): Mark[] {
    return [...this.marks.values()].filter(
      (mark) => mark.pageId === pageId && mark.state === 'confirmed' && mark.removals.length === 0,
    )
  }

  /** How often each mark occurs in a text. Marks that are not in the ledger are reported as strangers. */
  occurrences(text: string): { counts: Map<string, number>; strangers: string[] } {
    const counts = new Map<string, number>()
    const strangers: string[] = []
    for (const found of new Set(marksIn(text))) {
      counts.set(found, countOf(text, found))
      if (!this.marks.has(found)) strangers.push(found)
    }
    return { counts, strangers }
  }
}

/** When the mark was removed for sure, or null. */
export const removedAt = (mark: Mark): number | null =>
  mark.removals.find((removal) => removal.state === 'confirmed')?.confirmedAt ?? null
