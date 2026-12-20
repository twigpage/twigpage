import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { blocksToMarkdown, markdownToBlocks } from '../../src/markdown/index.ts'
import { document, inline, title } from './arbitraries.ts'
import { markdownish } from './fuzz-arbitraries.ts'
import { normalise } from './normalise.ts'
import { samplePage } from './sample.ts'
import { randomRuns } from './seed.ts'

const { seed, runs } = randomRuns('roundtrip.test.ts', 400)

const roundTrip = (blocks: unknown[]) => {
  const markdown = blocksToMarkdown(blocks as never)
  return { markdown, back: markdownToBlocks(markdown) }
}

describe('Markdown round trip', () => {
  it('keeps every document', () => {
    fc.assert(
      fc.property(document, (blocks) => {
        const { markdown, back } = roundTrip(blocks)
        expect(normalise(back), markdown).toEqual(normalise(blocks))
      }),
      { seed, numRuns: runs, verbose: true },
    )
  })

  it('keeps every paragraph text', () => {
    fc.assert(
      fc.property(inline, (content) => {
        const blocks = [{ type: 'paragraph', props: {}, content, children: [] }]
        const { markdown, back } = roundTrip(blocks)
        expect(normalise(back), markdown).toEqual(normalise(blocks))
      }),
      { seed, numRuns: runs * 3, verbose: true },
    )
  })

  it('keeps annotated documents and drops the comments', () => {
    fc.assert(
      fc.property(document, (blocks) => {
        const markdown = blocksToMarkdown(blocks as never, { annotate: () => '<!-- block x1 abc -->' })
        expect(normalise(markdownToBlocks(markdown)), markdown).toEqual(normalise(blocks))
      }),
      { seed, numRuns: runs, verbose: true },
    )
  })

  it('keeps the text around mentions, whatever the pages and people are called', () => {
    fc.assert(
      fc.property(inline, title, fc.constantFrom('paragraph', 'heading', 'toggleListItem'), (content, name, type) => {
        const names = { page: () => ({ title: name, url: '' }), user: () => name }
        const blocks = [{ type, props: {}, content, children: [] }]
        const markdown = blocksToMarkdown(blocks as never, { names })
        expect(normalise(markdownToBlocks(markdown)), markdown).toEqual(normalise(blocks))
      }),
      { seed, numRuns: runs * 3, verbose: true },
    )
  })

  it('never takes the plain-text fallback for written documents, samples or Markdown-like text', () => {
    const failures: unknown[] = []
    const onError = (error: unknown) => failures.push(error)
    markdownToBlocks(blocksToMarkdown(samplePage(300) as never), { onError })
    fc.assert(
      fc.property(document, (blocks) => {
        markdownToBlocks(blocksToMarkdown(blocks as never), { onError })
        markdownToBlocks(blocksToMarkdown(blocks as never, { annotate: () => '<!-- block x1 abc -->' }), { onError })
      }),
      { seed, numRuns: runs },
    )
    fc.assert(
      fc.property(markdownish, (markdown) => {
        markdownToBlocks(markdown, { onError })
      }),
      { seed, numRuns: runs * 2 },
    )
    expect(failures).toEqual([])
  })
})
