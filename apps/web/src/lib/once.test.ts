import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { once } from './once.ts'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

it('runs an action once while it is under way and for the time of a double click', async () => {
  const run = vi.fn(async () => 'made')
  const [first, second, other] = await Promise.all([once('new', run), once('new', run), once('other', run)])
  expect([first, second, other]).toEqual(['made', undefined, 'made'])
  await vi.advanceTimersByTimeAsync(300)
  expect(await once('new', run)).toBeUndefined()
  await vi.advanceTimersByTimeAsync(300)
  expect(await once('new', run)).toBe('made')
})

it('holds as long as a slow action takes, and lets a failed one be repeated', async () => {
  let fail = (_: Error) => {}
  const slow = once('slow', () => new Promise((_, reject) => (fail = reject)))
  await vi.advanceTimersByTimeAsync(5000)
  expect(await once('slow', async () => 1)).toBeUndefined()
  fail(new Error('no connection'))
  await expect(slow).rejects.toThrow('no connection')
  await vi.advanceTimersByTimeAsync(0)
  expect(await once('slow', async () => 1)).toBe(1)
})
