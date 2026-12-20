import { describe, expect, it } from 'vitest'
import { blocksToMarkdown, markdownToBlocks } from '../../src/markdown/index.ts'
import { samplePage } from './sample.ts'

/** Best of several runs, so a busy machine does not decide the result. */
function best(run: () => void, times = 7): number {
  let fastest = Number.POSITIVE_INFINITY
  for (let i = 0; i < times; i++) {
    const start = performance.now()
    run()
    fastest = Math.min(fastest, performance.now() - start)
  }
  return fastest
}

describe('Markdown speed', () => {
  it('handles 3,000 blocks quickly', () => {
    const blocks = samplePage(3000)
    const markdown = blocksToMarkdown(blocks as never)
    const write = best(() => blocksToMarkdown(blocks as never))
    const read = best(() => markdownToBlocks(markdown))
    console.log(`3,000 blocks: write ${write.toFixed(1)} ms, read ${read.toFixed(1)} ms`)
    // Targets are 50 ms and 300 ms; the margin absorbs a loaded test machine.
    expect(write).toBeLessThan(100)
    expect(read).toBeLessThan(300)
  })
})
