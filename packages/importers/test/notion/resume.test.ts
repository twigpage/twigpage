import { describe, expect, test } from 'vitest'
import type { MemoryTarget } from '../../src/common/memory-target.ts'
import { newTarget, normalise, run } from './helpers.ts'
import { buildWorkspace } from './workspace.ts'

/**
 * The process dies at the given write. A real stop never lets the run handle the error, so it comes with an abort:
 * the run must not take it for the failure of a single object and go on.
 */
function killAfter(target: MemoryTarget, killAt: number): AbortSignal {
  const controller = new AbortController()
  let writes = 0
  target.beforeWrite = () => {
    if (++writes !== killAt) return
    const error = new Error('killed')
    controller.abort(error)
    throw error
  }
  return controller.signal
}

describe('a run that is stopped and continued', () => {
  test('ends with the same result as a run without stop, wherever it was killed', async () => {
    const reference = newTarget()
    const expected = await run(buildWorkspace(), reference)
    const total = reference.writes
    expect(total).toBeGreaterThan(200)
    const points = [1, 3, 10, 40, 90, Math.floor(total / 3), Math.floor(total / 2), total - 30, total - 2]
    for (const killAt of points) {
      const api = buildWorkspace()
      const target = newTarget()
      const signal = killAfter(target, killAt)
      await expect(run(api, target, { checkpointEvery: 7, signal }), `kill at ${killAt}`).rejects.toThrow('killed')
      target.beforeWrite = null
      const result = await run(api, target, { checkpointEvery: 7 })
      expect(normalise(target), `kill at ${killAt}`).toEqual(normalise(reference))
      expect(result.counts, `kill at ${killAt}`).toEqual(expected.counts)
      expect(
        result.problems.map((p) => [p.kind, p.count]),
        `kill at ${killAt}`,
      ).toEqual(expected.problems.map((p) => [p.kind, p.count]))
    }
  }, 120_000)

  test('a run killed twice still finishes, without duplicates', async () => {
    const reference = newTarget()
    await run(buildWorkspace(), reference)
    const api = buildWorkspace()
    const target = newTarget()
    for (const killAt of [50, 120]) {
      const signal = killAfter(target, killAt)
      await expect(run(api, target, { signal })).rejects.toThrow('killed')
    }
    target.beforeWrite = null
    await run(api, target)
    expect(target.pages.size).toBe(reference.pages.size)
    expect(normalise(target)).toEqual(normalise(reference))
  }, 60_000)

  test('a cancelled run stops at once and can continue later', async () => {
    const reference = newTarget()
    await run(buildWorkspace(), reference)
    const api = buildWorkspace()
    const target = newTarget()
    const controller = new AbortController()
    let writes = 0
    target.beforeWrite = () => {
      if (++writes === 60) controller.abort(new Error('cancelled'))
    }
    await expect(run(api, target, { signal: controller.signal })).rejects.toThrow('cancelled')
    const afterCancel = target.writes
    expect(afterCancel).toBeLessThan(80)
    target.beforeWrite = null
    await run(api, target)
    expect(normalise(target)).toEqual(normalise(reference))
  }, 60_000)
})
