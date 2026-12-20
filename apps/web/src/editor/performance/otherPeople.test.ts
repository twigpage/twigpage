import { afterEach, describe, expect, it, vi } from 'vitest'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { changesOfOthers } from './otherPeople.ts'

const open: Awareness[] = []
const awareness = () => {
  const made = new Awareness(new Y.Doc())
  open.push(made)
  return made
}
afterEach(() => {
  for (const one of open.splice(0)) one.destroy()
})

const at = (clock: number) => ({ type: null, tname: null, item: { client: 7, clock }, assoc: 0 })
const other = (real: Awareness, state: Record<string, unknown>) => {
  real.states.set(7, state)
  real.emit('change', [{ added: [], updated: [7], removed: [] }, 'test'])
}

describe('the cursors of the others', () => {
  it('are announced, the own one is not', () => {
    const real = awareness()
    const listener = vi.fn()
    changesOfOthers(real).on('change', listener)
    real.setLocalStateField('cursor', { anchor: at(1), head: at(1) })
    expect(listener).not.toHaveBeenCalled()
    other(real, { cursor: null })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('are not shown at a place that cannot exist, and the rest of the person is', () => {
    const real = awareness()
    const wrapped = changesOfOthers(real)
    other(real, { user: { name: 'Ben' }, cursor: { anchor: at(3), head: at(4) } })
    expect(wrapped.getStates().get(7)).toEqual({ user: { name: 'Ben' }, cursor: { anchor: at(3), head: at(4) } })
    other(real, { user: { name: 'Ben' }, cursor: { anchor: at(3), head: at(-5) } })
    expect(wrapped.getStates().get(7)).toEqual({ user: { name: 'Ben' }, cursor: null })
  })

  it('never get the own one at a place that cannot exist', () => {
    const real = awareness()
    const wrapped = changesOfOthers(real)
    wrapped.setLocalStateField('cursor', { anchor: at(2), head: at(2) })
    wrapped.setLocalStateField('cursor', { anchor: at(-5), head: at(2) })
    expect(real.getLocalState()).toMatchObject({ cursor: { anchor: at(2) } })
    wrapped.setLocalStateField('cursor', null)
    expect(real.getLocalState()).toMatchObject({ cursor: null })
  })
})
