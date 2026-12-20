import { expect, it, vi } from 'vitest'
import { afterOwnChanges, ownChange } from './own-changes.ts'

it('waits for the last of the own changes, also when one fails', async () => {
  const now = vi.fn()
  afterOwnChanges(now)
  expect(now).toHaveBeenCalledTimes(1)

  const [first, second] = [Promise.withResolvers<string>(), Promise.withResolvers<string>()]
  const answers = [ownChange(() => first.promise), ownChange(() => second.promise)]
  const load = vi.fn()
  afterOwnChanges(load)
  first.reject(new Error('refused'))
  await expect(answers[0]).rejects.toThrow('refused')
  expect(load).not.toHaveBeenCalled()
  second.resolve('moved')
  expect(await answers[1]).toBe('moved')
  expect(load).toHaveBeenCalledTimes(1)
})
