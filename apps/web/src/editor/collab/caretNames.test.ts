import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { caretNames, NAME_SHOWN_MS } from './caretNames.ts'

/** What somebody else's browser sends: its changes of the page, and who it is. */
function otherPerson(mine: Y.Doc, awareness: Awareness, user: { id: string; name: string; color: string }) {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(mine))
  awareness.getStates().set(doc.clientID, { user, cursor: {} })
  return {
    doc,
    /** The object the editor hands to the function that draws a caret. */
    user: (awareness.getStates().get(doc.clientID) as { user: object }).user,
    types(text: string) {
      const before = Y.encodeStateVector(doc)
      doc.getText('page').insert(doc.getText('page').length, text)
      Y.applyUpdate(mine, Y.encodeStateAsUpdate(doc, before), 'server')
    },
    deletesFirstLetter() {
      const before = Y.encodeStateVector(doc)
      doc.getText('page').delete(0, 1)
      Y.applyUpdate(mine, Y.encodeStateAsUpdate(doc, before), 'server')
    },
  }
}

describe('names at the carets of people who write', () => {
  let doc: Y.Doc
  let awareness: Awareness
  beforeEach(() => {
    vi.useFakeTimers()
    doc = new Y.Doc()
    awareness = new Awareness(doc)
  })
  afterEach(() => {
    awareness.destroy()
    vi.useRealTimers()
  })
  const typing = (element: HTMLElement) => element.hasAttribute('data-typing')

  it('draws the caret as the editor does, with the name and the colour of the person', () => {
    const names = caretNames(awareness, doc)
    const caret = names.renderCursor({ id: 'u1', name: 'Ben Editor', color: '#1971c2' })
    expect(caret.className).toBe('bn-collaboration-cursor__base')
    const label = caret.querySelector<HTMLElement>('.bn-collaboration-cursor__caret > .bn-collaboration-cursor__label')!
    expect(label.textContent).toBe('Ben Editor')
    expect(label.style.backgroundColor).toBe('rgb(25, 113, 194)')
    expect(label.style.color).toBe('white')
    // A colour that is none: the editor's own fallback, with dark text on it.
    const odd = names.renderCursor({ name: 'Odd', color: 'red; background: url(x)' })
    const oddLabel = odd.querySelector<HTMLElement>('.bn-collaboration-cursor__label')!
    expect(oddLabel.style.backgroundColor).toBe('rgb(255, 165, 0)')
    expect(oddLabel.style.color).toBe('black')
  })

  it('shows the name while text of that person arrives, and two seconds longer', () => {
    const names = caretNames(awareness, doc)
    const stop = names.watch()
    const ben = otherPerson(doc, awareness, { id: 'u1', name: 'Ben Editor', color: '#1971c2' })
    const cleo = otherPerson(doc, awareness, { id: 'u2', name: 'Cleo Reader', color: '#2a7f3a' })
    const benCaret = names.renderCursor(ben.user)
    const cleoCaret = names.renderCursor(cleo.user)
    expect(typing(benCaret)).toBe(false)

    ben.types('H')
    expect(typing(benCaret)).toBe(true)
    expect(typing(cleoCaret)).toBe(false)
    // Every letter starts the two seconds again: no flicker in the middle of a sentence.
    vi.advanceTimersByTime(NAME_SHOWN_MS - 100)
    ben.types('i')
    vi.advanceTimersByTime(NAME_SHOWN_MS - 100)
    expect(typing(benCaret)).toBe(true)
    vi.advanceTimersByTime(200)
    expect(typing(benCaret)).toBe(false)
    stop()
  })

  it('stays quiet for the own writing, for people without a caret and after the page is closed', () => {
    const timersBefore = vi.getTimerCount()
    const names = caretNames(awareness, doc)
    const stop = names.watch()
    const ben = otherPerson(doc, awareness, { id: 'u1', name: 'Ben Editor', color: '#1971c2' })
    const benCaret = names.renderCursor(ben.user)
    doc.getText('page').insert(0, 'my own words')
    expect(typing(benCaret)).toBe(false)
    // Somebody whose caret was never drawn, e.g. because it is in a part of the page that is not shown.
    otherPerson(doc, awareness, { id: 'u3', name: 'Dana Guest', color: '#9c36b5' }).types('x')
    expect(typing(benCaret)).toBe(false)

    ben.types('a')
    expect(typing(benCaret)).toBe(true)
    stop()
    // The name goes with the editor's plugins, and no timer is left behind.
    expect(typing(benCaret)).toBe(false)
    expect(vi.getTimerCount()).toBe(timersBefore)
    ben.types('b')
    expect(typing(benCaret)).toBe(false)
    expect(vi.getTimerCount()).toBe(timersBefore)
  })

  it('finds the connection of a caret by the person when the object was copied on the way', () => {
    const names = caretNames(awareness, doc)
    const stop = names.watch()
    const ben = otherPerson(doc, awareness, { id: 'u1', name: 'Ben Editor', color: '#1971c2' })
    const caret = names.renderCursor({ ...ben.user })
    ben.types('x')
    expect(typing(caret)).toBe(true)
    stop()
  })
})
