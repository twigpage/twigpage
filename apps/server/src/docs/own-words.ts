import { isServerClientId } from '@twigpage/schema/editor'
import * as Y from 'yjs'

// biome-ignore lint/suspicious/noExplicitAny: the event type of a Yjs type is of no interest here.
type AnyType = Y.AbstractType<any>

/** Where something is now that was somewhere else before, as `Rescue` notes it. */
type Traces = ReadonlyMap<
  number,
  { readonly list: readonly { clock: number; length: number; to: Y.ID; relation: string }[] }
>

/** The first of some sorted ranges that ends after a place. */
function firstAfter(ranges: readonly { at: number; length: number }[], place: number): number {
  let low = 0
  let high = ranges.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (ranges[middle]!.at + ranges[middle]!.length <= place) low = middle + 1
    else high = middle
  }
  return low
}

/** What one person wrote in one update. */
export interface Written {
  client: number
  from: number
  to: number
}

/** Longer ways back are not of simultaneous changes. */
const MOST_STEPS = 1000

/**
 * Tells which words of a content somebody wrote on purpose, and which are there only because the text was copied.
 *
 * Whoever changes the type of a line, or moves it, writes its whole text again. If somebody else is typing a word in it
 * at that moment, the copy has only the beginning of the word, and the line is the same as the one with the whole word
 * (`isWithin`). But `a` is also the beginning of `all`: if the author of the copy typed it, it is a word of their own,
 * and the copy must not go without notice.
 *
 * A letter is copied if its author wrote it in one go with the content around it. If it is known where it was before,
 * the one who typed it there must have been somebody else. A browser that was away for a moment sends everything at
 * once: if its update has text that is deleted again already (`mixed`), its author typed something before the copy, and
 * nobody knows what. Then every word counts as typed: in doubt, both copies stay.
 */
export class OwnWords {
  readonly #traces: Traces
  readonly #mixed: readonly Written[]
  /** The traces by where they lead to; made when the first word needs it. */
  #back: Map<number, { at: number; length: number; from: Y.ID }[]> | null = null

  constructor(traces: Traces = new Map(), mixed: readonly Written[] = []) {
    this.#traces = traces
    this.#mixed = mixed
  }

  /** For `isWithin`: whether somebody typed one of the signs of this content themselves. */
  typedIn(content: AnyType): (from: number, to: number) => boolean {
    const look = () => {
      const { client, clock } = this.#written(content._item!.id)
      const isMixed = this.#mixed.some((one) => one.client === client && clock >= one.from && clock < one.to)
      return { author: client, isMixed, signs: this.#signsOf(content) }
    }
    // Only for a text that is nearly the same as another one.
    let looked: ReturnType<typeof look> | null = null
    return (from, to) => {
      looked ??= look()
      const { author, isMixed, signs } = looked
      for (let index = firstAfter(signs, from); index < signs.length && signs[index]!.at < to; index++) {
        const { at, id, length, isCopied } = signs[index]!
        for (let sign = Math.max(from, at); sign < Math.min(to, at + length); sign++)
          if (this.#isTyped(Y.createID(id.client, id.clock + sign - at), author, isCopied && !isMixed)) return true
      }
      return false
    }
  }

  #isTyped(id: Y.ID, author: number, isCopied: boolean): boolean {
    const written = this.#written(id)
    if (written.client !== author) return true
    let before = this.#before(written)
    if (!before) return !isCopied
    for (let step = 0, next = this.#before(before); next && step < MOST_STEPS; step++, next = this.#before(before))
      before = next
    return before.client === author
  }

  /** What a person wrote, for something that the server had to put somewhere else. */
  #written(id: Y.ID): Y.ID {
    let written = id
    for (let step = 0; isServerClientId(written.client) && step < MOST_STEPS; step++) {
      const before = this.#before(written)
      if (!before) break
      written = before
    }
    return written
  }

  #before({ client, clock }: Y.ID): Y.ID | null {
    this.#back ??= this.#readBack()
    const list = this.#back.get(client) ?? []
    const found = list[firstAfter(list, clock)]
    if (!found || found.at > clock) return null
    return Y.createID(found.from.client, found.from.clock + clock - found.at)
  }

  #readBack() {
    const back = new Map<number, { at: number; length: number; from: Y.ID }[]>()
    for (const [client, { list }] of this.#traces)
      for (const { clock, length, to, relation } of list) {
        if (relation !== 'is') continue
        const entry = back.get(to.client) ?? []
        entry.push({ at: to.clock, length, from: Y.createID(client, clock) })
        back.set(to.client, entry)
      }
    for (const list of back.values()) list.sort((a, b) => a.at - b.at)
    return back
  }

  /** The signs as `isWithin` gets them: one for the start and the end of each element, none for texts. */
  #signsOf(content: AnyType): { at: number; id: Y.ID; length: number; isCopied: boolean }[] {
    const signs: { at: number; id: Y.ID; length: number; isCopied: boolean }[] = []
    const start = this.#written(content._item!.id)
    // What comes next if the content was written in one go: Yjs numbers the elements, texts and letters in their order,
    // and the attributes of an element after what is in it.
    let next = start.clock + 1
    let at = 0
    const follow = (item: Y.Item): boolean => {
      const { client, clock } = this.#written(item.id)
      if (client !== start.client || clock !== next) return false
      next += item.length
      return true
    }
    const walk = (parent: AnyType) => {
      for (let item = parent._start; item; item = item.right) {
        if (item.deleted) continue
        const isCopied = follow(item)
        if (!item.countable) continue
        const inner = item.content instanceof Y.ContentType ? item.content.type : null
        if (!(inner instanceof Y.XmlText)) {
          const length = inner ? 1 : item.length
          signs.push({ at, id: item.id, length, isCopied })
          at += length
        }
        if (!inner) continue
        walk(inner)
        for (const attribute of inner._map.values()) {
          const { client, clock } = this.#written(attribute.id)
          if (client === start.client && clock >= next) next = clock + attribute.length
        }
        if (!(inner instanceof Y.XmlText)) at++
      }
    }
    walk(content)
    return signs
  }
}
