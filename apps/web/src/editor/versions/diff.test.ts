import { describe, expect, it } from 'vitest'
import { blockText, type DiffBlock, diffBlocks, diffWords, OBJECT_CHAR, tokenize } from './diff.ts'

const p = (id: string, text: string, children: DiffBlock[] = []): DiffBlock => ({
  id,
  type: 'paragraph',
  props: {},
  content: text ? [{ type: 'text', text, styles: {} }] : [],
  children,
})

describe('block text', () => {
  it('joins text and link text and counts inline objects as one character', () => {
    expect(
      blockText([
        { type: 'text', text: 'Hello ', styles: {} },
        { type: 'link', href: 'https://example.com', content: [{ type: 'text', text: 'there', styles: {} }] },
        { type: 'pageMention', props: { pageId: 'x' } },
      ]),
    ).toBe(`Hello there${OBJECT_CHAR}`)
  })

  it('treats plain content as text and tables as empty', () => {
    expect(blockText('const a = 1')).toBe('const a = 1')
    expect(blockText({ type: 'tableContent', rows: [] })).toBe('')
  })
})

describe('word diff', () => {
  it('keeps every character in order', () => {
    expect(tokenize('a  b\tc').join('')).toBe('a  b\tc')
  })

  it('finds added and removed words', () => {
    expect(diffWords('the quick fox', 'the slow brown fox')).toEqual([
      { kind: 'same', text: 'the ' },
      { kind: 'removed', text: 'quick' },
      { kind: 'added', text: 'slow brown' },
      { kind: 'same', text: ' fox' },
    ])
  })

  it('handles empty texts', () => {
    expect(diffWords('', 'new')).toEqual([{ kind: 'added', text: 'new' }])
    expect(diffWords('old', '')).toEqual([{ kind: 'removed', text: 'old' }])
    expect(diffWords('', '')).toEqual([])
  })
})

describe('block diff', () => {
  it('reports nothing for equal documents', () => {
    const doc = [p('a', 'one'), p('b', 'two')]
    const diff = diffBlocks(doc, structuredClone(doc))
    expect(diff.changes.size).toBe(0)
    expect(diff.removed).toEqual([])
    expect(diff.summary).toEqual({ added: 0, changed: 0, removed: 0, moved: 0 })
  })

  it('finds added, changed and removed blocks', () => {
    const before = [p('a', 'one'), p('b', 'two'), p('c', 'three')]
    const after = [p('a', 'one'), p('b', 'two and more'), p('d', 'four')]
    const diff = diffBlocks(before, after)
    expect(diff.changes.get('b')).toBe('changed')
    expect(diff.changes.get('d')).toBe('added')
    expect(diff.changes.has('a')).toBe(false)
    expect(diff.words.get('b')).toEqual([
      { kind: 'same', text: 'two' },
      { kind: 'added', text: ' and more' },
    ])
    expect(diff.removed).toEqual([{ block: before[2], text: 'three', afterId: 'b', parentId: null }])
    expect(diff.summary).toEqual({ added: 1, changed: 1, removed: 1, moved: 0 })
  })

  it('counts a change of properties or type as a change', () => {
    const diff = diffBlocks([p('a', 'x')], [{ ...p('a', 'x'), type: 'heading', props: { level: 2 } }])
    expect(diff.changes.get('a')).toBe('changed')
    expect(diff.words.has('a')).toBe(false)
  })

  it('marks only the block that moved, not its neighbours', () => {
    const before = [p('a', '1'), p('b', '2'), p('c', '3'), p('d', '4')]
    const after = [p('a', '1'), p('c', '3'), p('d', '4'), p('b', '2')]
    const diff = diffBlocks(before, after)
    expect([...diff.changes]).toEqual([['b', 'moved']])
  })

  it('notices a block moved into another block', () => {
    const before = [p('a', '1'), p('b', '2')]
    const after = [p('a', '1', [p('b', '2')])]
    expect(diffBlocks(before, after).changes.get('b')).toBe('moved')
  })

  it('handles nested children and shows a removed parent once with its children', () => {
    const before = [p('a', 'parent', [p('a1', 'child one'), p('a2', 'child two')]), p('b', 'next')]
    const after = [p('b', 'next', [p('n', 'new child')])]
    const diff = diffBlocks(before, after)
    expect(diff.removed).toHaveLength(1)
    expect(diff.removed[0]).toMatchObject({ text: 'parent\nchild one\nchild two', afterId: null, parentId: null })
    expect(diff.changes.get('n')).toBe('added')
    expect(diff.summary.removed).toBe(1)
  })

  it('places a removed child inside its kept parent', () => {
    const before = [p('a', 'parent', [p('a1', 'first'), p('a2', 'second')])]
    const after = [p('a', 'parent', [p('a2', 'second')])]
    expect(diffBlocks(before, after).removed[0]).toMatchObject({ afterId: null, parentId: 'a' })
  })

  it('stays fast for pages with thousands of blocks', () => {
    const before = Array.from({ length: 3000 }, (_, i) => p(`b${i}`, `paragraph number ${i}`))
    const after = [...before.slice(1), before[0]!].map((block, i) => (i === 10 ? p(block.id, 'edited') : block))
    const started = performance.now()
    const diff = diffBlocks(before, after)
    expect(performance.now() - started).toBeLessThan(1000)
    expect(diff.changes.get('b0')).toBe('moved')
    expect(diff.summary.changed).toBe(1)
    expect(diff.summary.moved).toBe(1)
  })
})
