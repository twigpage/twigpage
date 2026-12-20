import { describe, expect, test } from 'vitest'
import { newTarget, run } from './helpers.ts'
import { buildWorkspace, IDS } from './workspace.ts'

describe('large sources', () => {
  test('a page with 10,000 blocks and a database with 2,000 rows, past the limit of one query', async () => {
    const api = buildWorkspace({ tasks: 2000, bigPage: 10_000 })
    // A lower limit per query shows that rows beyond it are read in further windows.
    api.queryLimit = 700
    const target = newTarget()
    const started = performance.now()
    const result = await run(api, target)
    const seconds = (performance.now() - started) / 1000
    const big = target.bySource(IDS.big)!
    expect(big.content).toHaveLength(10_000)
    expect(new Set(big.content.map((b) => b.id)).size).toBe(10_000)
    const tasks = target.children(target.bySource(IDS.tasks)!.id)
    expect(tasks.filter((t) => !t.template)).toHaveLength(2000)
    expect(result.counts.rows).toBe(2000 + 2 + 5 + 3 + 6 + 2)
    expect(result.problems.find((p) => p.kind === 'changed_on_both_sides')).toBeUndefined()
    console.log(`Large import: ${seconds.toFixed(1)} s, ${api.log.length} requests, ${result.counts.blocks} blocks`)
    expect(seconds).toBeLessThan(60)
  }, 120_000)
})
