import { describe, expect, it } from 'vitest'
import { colorOf, PERSON_COLORS, presentPeople } from './presence.ts'
import { collabReaction } from './protocol.ts'
import {
  type ConnectionEvent,
  type ConnectionState,
  canType,
  fateOfText,
  initialConnectionState,
  reduceConnection,
  saveIndicator,
} from './status.ts'

/** The app asks before leaving as long as the text has a fate to wait for. */
const asksBeforeLeaving = (state: ConnectionState) => fateOfText(state) !== null

const run = (...events: ConnectionEvent[]): ConnectionState => events.reduce(reduceConnection, initialConnectionState)

describe('connection state', () => {
  it('starts connecting and is saved after the first sync', () => {
    expect(saveIndicator(run())).toBe('connecting')
    const synced = run({ type: 'status', status: 'connected' }, { type: 'synced' })
    expect(synced.phase).toBe('synced')
    expect(saveIndicator(synced)).toBe('saved')
  })

  it('shows saving from the first change until the server has written it to the database', () => {
    const typing = run({ type: 'synced' }, { type: 'changed' })
    expect(saveIndicator(typing)).toBe('saving')
    expect(asksBeforeLeaving(typing)).toBe(true)
    const saved = reduceConnection(typing, { type: 'persisted' })
    expect(saveIndicator(saved)).toBe('saved')
    expect(asksBeforeLeaving(saved)).toBe(false)
  })

  it('keeps the same state for further keys, so nothing is notified', () => {
    const typing = run({ type: 'synced' }, { type: 'changed' })
    expect(reduceConnection(typing, { type: 'changed' })).toBe(typing)
    const saved = reduceConnection(typing, { type: 'persisted' })
    expect(reduceConnection(saved, { type: 'persisted' })).toBe(saved)
  })

  it('keeps typing possible while offline and is saved only when the server says so again', () => {
    const offline = run({ type: 'synced' }, { type: 'status', status: 'disconnected' }, { type: 'changed' })
    expect(saveIndicator(offline)).toBe('offline')
    expect(canType(offline, 'edit')).toBe(true)
    expect(asksBeforeLeaving(offline)).toBe(true)
    const reconnecting = reduceConnection(offline, { type: 'status', status: 'connecting' })
    expect(reconnecting.phase).toBe('offline')
    const back = reduceConnection(reduceConnection(reconnecting, { type: 'status', status: 'connected' }), {
      type: 'synced',
    })
    expect(back.phase).toBe('synced')
    expect(saveIndicator(back)).toBe('saving')
    expect(saveIndicator(reduceConnection(back, { type: 'persisted' }))).toBe('saved')
  })

  it('asks before leaving only while something is not saved, also offline', () => {
    const lost: ConnectionEvent = { type: 'status', status: 'disconnected' }
    expect(asksBeforeLeaving(run(lost))).toBe(false)
    expect(asksBeforeLeaving(run({ type: 'synced' }, lost))).toBe(false)
    expect(asksBeforeLeaving(run({ type: 'synced' }, { type: 'changed' }, { type: 'persisted' }, lost))).toBe(false)
    expect(asksBeforeLeaving(run({ type: 'synced' }, { type: 'changed' }, lost))).toBe(true)
    expect(asksBeforeLeaving(run({ type: 'synced' }, lost, { type: 'changed' }))).toBe(true)
  })

  it('does not ask any more when the connection ended and the text was copied', () => {
    const typed = run({ type: 'synced' }, { type: 'changed' })
    expect(asksBeforeLeaving(reduceConnection(typed, { type: 'copied' }))).toBe(true)
    const ended = reduceConnection(typed, { type: 'ended', reason: 'restored' })
    expect(asksBeforeLeaving(ended)).toBe(true)
    expect(asksBeforeLeaving(reduceConnection(ended, { type: 'copied' }))).toBe(false)
  })

  it('takes nothing for saved that was written before the database was put back to a backup', () => {
    const saved = run({ type: 'synced' }, { type: 'changed' }, { type: 'persisted' })
    expect(asksBeforeLeaving(reduceConnection(saved, { type: 'ended', reason: 'restored' }))).toBe(true)
    expect(asksBeforeLeaving(reduceConnection(saved, { type: 'ended', reason: 'access' }))).toBe(false)
    // Somebody who has only read loses nothing.
    expect(asksBeforeLeaving(run({ type: 'synced' }, { type: 'ended', reason: 'restored' }))).toBe(false)
  })

  it('still asks when the right to write ends before the last change was saved', () => {
    const changed = run({ type: 'synced' }, { type: 'changed' })
    expect(asksBeforeLeaving(reduceConnection(changed, { type: 'scope', readOnly: true }))).toBe(true)
    expect(asksBeforeLeaving(reduceConnection(changed, { type: 'ended', reason: 'restored' }))).toBe(true)
    // A reader's editor may tidy up its copy; that is nothing to lose.
    expect(asksBeforeLeaving(run({ type: 'scope', readOnly: true }, { type: 'synced' }, { type: 'changed' }))).toBe(
      false,
    )
  })

  it('says what becomes of the text: sent later, or refused', () => {
    const typed = run({ type: 'synced' }, { type: 'changed' })
    expect(fateOfText(typed)).toBe('sending')
    expect(fateOfText(reduceConnection(typed, { type: 'status', status: 'disconnected' }))).toBe('sending')
    expect(fateOfText(reduceConnection(typed, { type: 'ended', reason: 'unauthenticated' }))).toBe('sending')
    for (const reason of ['access', 'deleted', 'schema_version', 'too_large', 'restored'] as const)
      expect(fateOfText(reduceConnection(typed, { type: 'ended', reason }))).toBe('refused')
    const lowered = reduceConnection(typed, { type: 'scope', readOnly: true })
    expect(fateOfText(lowered)).toBe('refused')
    expect(fateOfText(reduceConnection(lowered, { type: 'copied' }))).toBeNull()
    expect(fateOfText(reduceConnection(typed, { type: 'givenUp' }))).toBeNull()
  })

  it('never says "read only" or "ended" alone while something typed is not saved', () => {
    const typed = run({ type: 'synced' }, { type: 'changed' })
    expect(saveIndicator(reduceConnection(typed, { type: 'scope', readOnly: true }))).toBe('notSaved')
    expect(saveIndicator(reduceConnection(typed, { type: 'ended', reason: 'access' }))).toBe('notSaved')
    expect(saveIndicator(run({ type: 'synced' }, { type: 'ended', reason: 'access' }))).toBe('ended')
  })

  it('counts a copy only as long as nothing can be typed', () => {
    const copied = run({ type: 'synced' }, { type: 'changed' }, { type: 'scope', readOnly: true }, { type: 'copied' })
    const back = reduceConnection(copied, { type: 'scope', readOnly: false })
    expect(fateOfText(back)).toBe('sending')
  })

  it('goes on with what was typed when the server is asked again', () => {
    const typed = run({ type: 'synced' }, { type: 'changed' })
    for (const reason of ['access', 'deleted', 'unauthenticated', 'too_large'] as const) {
      const again = reduceConnection(reduceConnection(typed, { type: 'ended', reason }), { type: 'resumed' })
      expect(again.phase).toBe('offline')
      expect(fateOfText(again)).toBe('sending')
    }
    // These answers are about this tab itself, which would get them again.
    for (const reason of ['schema_version', 'restored'] as const) {
      const ended = reduceConnection(typed, { type: 'ended', reason })
      expect(reduceConnection(ended, { type: 'resumed' })).toBe(ended)
    }
    expect(reduceConnection(typed, { type: 'resumed' })).toBe(typed)
  })

  it('is read-only for a read-only scope and for roles below edit', () => {
    const readOnly = run({ type: 'synced' }, { type: 'scope', readOnly: true })
    expect(saveIndicator(readOnly)).toBe('readOnly')
    expect(canType(readOnly, 'full')).toBe(false)
    expect(canType(run({ type: 'synced' }), 'comment')).toBe(false)
    expect(canType(run({ type: 'synced' }), 'view')).toBe(false)
    expect(canType(run({ type: 'synced' }), 'edit')).toBe(true)
  })

  it('ends for good after a final reason and ignores everything afterwards', () => {
    const ended = run({ type: 'synced' }, { type: 'ended', reason: 'access' })
    expect(ended.phase).toBe('accessWithdrawn')
    expect(canType(ended, 'full')).toBe(false)
    expect(reduceConnection(ended, { type: 'synced' })).toBe(ended)
    expect(run({ type: 'ended', reason: 'schema_version' }).phase).toBe('outdated')
    expect(run({ type: 'ended', reason: 'deleted' }).phase).toBe('deleted')
    expect(run({ type: 'ended', reason: 'too_large' }).phase).toBe('tooLarge')
    expect(run({ type: 'ended', reason: 'restored' }).phase).toBe('restored')
  })

  it('treats an unavailable document as a passing problem', () => {
    const state = run({ type: 'unavailable' })
    expect(state.phase).toBe('offline')
    expect(reduceConnection(state, { type: 'synced' }).phase).toBe('synced')
  })
})

describe('a change that nests too deeply', () => {
  it('ends the connection for good and marks what is here as not saved', () => {
    const synced = reduceConnection(initialConnectionState, { type: 'synced' })
    const ended = reduceConnection(synced, { type: 'ended', reason: 'too_deep' })
    expect(ended.phase).toBe('tooDeep')
    expect(ended.persisted).toBe(false)
    expect(reduceConnection(ended, { type: 'resumed' }).phase).toBe('tooDeep')
  })
})

describe('reasons from the server', () => {
  it('maps every reason of the protocol', () => {
    expect(collabReaction('schema-version')).toEqual({ kind: 'end', reason: 'schema_version' })
    expect(collabReaction('no-access')).toEqual({ kind: 'end', reason: 'access' })
    expect(collabReaction('deleted')).toEqual({ kind: 'end', reason: 'deleted' })
    expect(collabReaction('unauthenticated')).toEqual({ kind: 'end', reason: 'unauthenticated' })
    expect(collabReaction('too-large')).toEqual({ kind: 'end', reason: 'too_large' })
    expect(collabReaction('too-deep')).toEqual({ kind: 'end', reason: 'too_deep' })
    expect(collabReaction('restored')).toEqual({ kind: 'end', reason: 'restored' })
    expect(collabReaction('access-changed')).toEqual({ kind: 'reconnect' })
    expect(collabReaction('unavailable')).toEqual({ kind: 'retryLater' })
  })

  it('ignores ordinary close reasons', () => {
    expect(collabReaction('')).toBeNull()
    expect(collabReaction(undefined)).toBeNull()
    expect(collabReaction('Connection closed')).toBeNull()
  })
})

describe('presence', () => {
  const person = (id: string, name: string) => ({ user: { id, name, color: colorOf(id) } })

  it('lists each other person once, sorted, without the own connections', () => {
    const states = new Map<number, Record<string, unknown>>([
      [1, person('me', 'Me')],
      [2, person('b', 'Sam')],
      [3, person('a', 'Alex')],
      [4, person('b', 'Sam')],
      [5, person('me', 'Me')],
      [6, {}],
    ])
    const people = presentPeople(states, 1, 'me')
    expect(people.map((p) => [p.name, p.sessions])).toEqual([
      ['Alex', 1],
      ['Sam', 2],
    ])
  })

  it('gives a person the same colour everywhere', () => {
    expect(colorOf('some-user')).toBe(colorOf('some-user'))
    expect(PERSON_COLORS).toContain(colorOf('another-user'))
  })
})
