import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useEnter } from './useEnter.ts'

const setup = () => {
  const run = vi.fn()
  const hook = renderHook(({ typed, ready, result }) => useEnter(typed, ready, () => run(result)), {
    initialProps: { typed: 'de', ready: false, result: 'old' },
  })
  return { run, hook, press: () => act(() => hook.result.current.press()) }
}

it('waits for the results of what is typed, and uses the new ones', () => {
  const { run, hook, press } = setup()
  press()
  expect(run).not.toHaveBeenCalled()
  expect(hook.result.current.waiting).toBe(true)
  hook.rerender({ typed: 'de', ready: true, result: 'new' })
  expect(run.mock.calls).toEqual([['new']])
  hook.rerender({ typed: 'des', ready: false, result: 'new' })
  hook.rerender({ typed: 'des', ready: true, result: 'newer' })
  expect(run).toHaveBeenCalledTimes(1)
  press()
  expect(run).toHaveBeenLastCalledWith('newer')
})

it('forgets the key when somebody types on', () => {
  const { run, hook, press } = setup()
  press()
  hook.rerender({ typed: 'des', ready: false, result: 'old' })
  hook.rerender({ typed: 'des', ready: true, result: 'new' })
  expect(run).not.toHaveBeenCalled()
})

it('does not wait for a result that was chosen in the list', () => {
  const { run, hook, press } = setup()
  act(() => hook.result.current.choose())
  press()
  expect(run).toHaveBeenLastCalledWith('old')
  hook.rerender({ typed: 'des', ready: false, result: 'old' })
  press()
  expect(run).toHaveBeenCalledTimes(1)
})
