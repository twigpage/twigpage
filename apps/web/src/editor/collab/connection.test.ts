import { encodeLostWords, SAVED_MESSAGE } from '@twigpage/schema/editor'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { lostWhenLeaving, unsentOn } from '../../lib/unsent.ts'
import { connectPage, type PageConnection } from './connection.ts'
import { canType, isFinal } from './status.ts'

let connection: PageConnection

/** A connection whose server never answers; the tests play its messages. */
const open = () => {
  connection = connectPage('page', { url: 'ws://127.0.0.1:9' })
  return connection
}
const write = (text: string, origin?: unknown) =>
  connection.doc.transact(() => connection.doc.getText('t').insert(0, text), origin)
const serverSays = (payload: string) => connection.provider.receiveStateless(payload)
const serverConfirms = () => connection.provider.decrementUnsyncedChanges()

afterEach(() => connection.destroy())

describe('saved state of a connection', () => {
  it('is saved only after the server has confirmed and stored the last change', () => {
    open()
    expect(connection.getState().persisted).toBe(true)
    write('a')
    expect(connection.getState().persisted).toBe(false)
    serverSays(SAVED_MESSAGE)
    expect(connection.getState().persisted, 'the message is about an older state').toBe(false)
    serverConfirms()
    expect(connection.getState().persisted, 'received is not stored').toBe(false)
    serverSays('something else')
    expect(connection.getState().persisted).toBe(false)
    serverSays(SAVED_MESSAGE)
    expect(connection.getState().persisted).toBe(true)
  })

  it('tells listeners once for many keys, and nothing for changes of others', () => {
    open()
    let told = 0
    connection.subscribe(() => told++)
    write('from somebody else', connection.provider)
    expect(told).toBe(0)
    for (const key of 'many keys') write(key)
    expect(told).toBe(1)
  })
})

describe('what is sent together', () => {
  /** Fakes the timers, so that nothing is sent because of the time. */
  const sentBy = (act: (group: Y.XmlFragment) => void): string[] => {
    vi.useFakeTimers()
    try {
      const { doc, provider } = open()
      const copy = new Y.Doc()
      const states: string[] = []
      vi.spyOn(provider, 'send').mockImplementation((_message, { update }: { update?: Uint8Array }) => {
        if (!update) return
        Y.applyUpdate(copy, update)
        states.push(copy.getXmlFragment('document').toString())
      })
      const block = new Y.XmlElement('paragraph')
      block.insert(0, [new Y.XmlText('a')])
      doc.getXmlFragment('document').insert(0, [block])
      act(doc.getXmlFragment('document'))
      vi.advanceTimersByTime(50)
      return states
    } finally {
      vi.useRealTimers()
    }
  }
  const type = (group: Y.XmlFragment, text: string) => {
    const line = (group.get(0) as Y.XmlElement).get(0) as Y.XmlText
    for (const letter of text) line.insert(line.length, letter)
  }
  const turn = (group: Y.XmlFragment) =>
    group.doc!.transact(() => {
      const text = ((group.get(0) as Y.XmlElement).get(0) as Y.XmlText).toString()
      const heading = new Y.XmlElement('heading')
      heading.insert(0, [new Y.XmlText(text)])
      group.delete(0)
      group.insert(0, [heading])
    })

  it('are keys pressed shortly after each other', () => {
    expect(sentBy((group) => type(group, 'bc'))).toEqual(['<paragraph>abc</paragraph>'])
  })

  it('are never the letters before or after a change of the block and that change', () => {
    const states = sentBy((group) => {
      type(group, 'bc')
      turn(group)
      type(group, 'de')
    })
    expect(states).toEqual(['<paragraph>abc</paragraph>', '<heading>abc</heading>', '<heading>abcde</heading>'])
  })

  it('every message is counted once, so that the page is saved when all are confirmed', () => {
    sentBy((group) => {
      type(group, 'b')
      turn(group)
      type(group, 'c')
    })
    for (const left of [2, 1, 0]) {
      expect(connection.provider.hasUnsyncedChanges).toBe(true)
      serverConfirms()
      expect(connection.provider.unsyncedChanges).toBe(left)
    }
    serverSays(SAVED_MESSAGE)
    expect(connection.getState().persisted).toBe(true)
  })
})

describe('words that the server has no place for', () => {
  it('are kept until the person has seen them, with all that follows them', () => {
    open()
    write('typed')
    serverSays(encodeLostWords({ id: 'a', text: 'one' }))
    serverSays(encodeLostWords({ id: 'a', text: 'one two' }))
    serverSays(encodeLostWords({ id: 'b', text: 'three' }))
    const displaced = () => unsentOn('page').filter(({ fate }) => fate === 'displaced')
    const [words, ...more] = displaced()
    expect(more).toEqual([])
    expect(words?.text?.(undefined as never)).toBe('one two\nthree')
    serverConfirms()
    serverSays(SAVED_MESSAGE)
    expect(connection.getState().persisted).toBe(true)
    expect(displaced()).toEqual([words])
    // They are in a version, so nobody has to stay on the page for them.
    expect(lostWhenLeaving()).toEqual([])
    words?.discard?.()
    expect(unsentOn('page')).toEqual([])
    serverSays(encodeLostWords({ id: 'b', text: 'three four' }))
    expect(displaced()[0]?.text?.(undefined as never)).toBe('three four')
  })
})

describe('a server that refuses the connection', () => {
  const refuse = (reason: string) => connection.provider.permissionDeniedHandler(reason)

  it('is asked again when the reason is unknown, and typing stays possible', () => {
    vi.useFakeTimers()
    try {
      open()
      connection.provider.synced = true
      write('typed offline')
      const ask = vi.spyOn(connection.provider, 'authenticate').mockResolvedValue()
      for (const times of [1, 2, 3]) {
        // What Hocuspocus says when the server has an error, for example while its database restarts.
        refuse('permission-denied')
        expect(connection.getState().phase).toBe('offline')
        expect(canType(connection.getState(), 'edit')).toBe(true)
        vi.advanceTimersByTime(5000)
        expect(ask).toHaveBeenCalledTimes(times)
      }
      expect(connection.getState().persisted).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('is not asked again after a final reason', () => {
    open()
    refuse('no-access')
    expect(isFinal(connection.getState().phase)).toBe(true)
  })
})
