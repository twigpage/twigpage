import { type Node, Schema } from 'prosemirror-model'
import { EditorState } from 'prosemirror-state'
import type { ReplaceStep } from 'prosemirror-transform'
import { describe, expect, it } from 'vitest'
import { replaceChangedPart } from './minimalChange.ts'

const blocks = new Schema({
  nodes: {
    doc: { content: 'block+' },
    block: { content: 'line block*', attrs: { id: { default: 0 }, level: { default: 0 } } },
    line: { content: 'text*' },
    text: {},
  },
  marks: { bold: {} },
})

const block = (id: number, text: string, level = 0, bold = false, children: Node[] = []): Node =>
  blocks.node('block', { id, level }, [
    blocks.node('line', null, text ? [blocks.text(text, bold ? [blocks.marks.bold.create()] : [])] : []),
    ...children,
  ])
const doc = (...children: Node[]): Node => blocks.node('doc', null, children)

function change(before: Node, after: Node) {
  const tr = EditorState.create({ doc: before }).tr
  const done = replaceChangedPart(tr, after.content)
  expect(done).toBe(true)
  expect(tr.doc.eq(after)).toBe(true)
  const step = tr.steps[0] as ReplaceStep | undefined
  return { tr, steps: tr.steps.length, removed: step ? step.to - step.from : 0, added: step?.slice.size ?? 0 }
}

describe('minimal change', () => {
  it('adds no step when nothing differs', () => {
    expect(change(doc(block(1, 'a')), doc(block(1, 'a'))).steps).toBe(0)
  })

  it('exchanges only the characters that differ', () => {
    expect(change(doc(block(1, 'hello'), block(2, 'b')), doc(block(1, 'helo'), block(2, 'b')))).toMatchObject({
      steps: 1,
      removed: 1,
      added: 0,
    })
    expect(change(doc(block(1, 'aaa')), doc(block(1, 'aaaa')))).toMatchObject({ steps: 1, removed: 0, added: 1 })
  })

  it('keeps the node objects of everything else', () => {
    const before = doc(block(1, 'a'), block(2, 'b'), block(3, 'c'))
    const { tr } = change(before, doc(block(1, 'a'), block(2, 'x'), block(3, 'c')))
    expect(tr.doc.child(0)).toBe(before.child(0))
    expect(tr.doc.child(2)).toBe(before.child(2))
  })

  it('finds a change inside of nested blocks', () => {
    const page = (text: string) => doc(block(1, 'a', 0, false, [block(2, 'b'), block(3, text)]), block(4, 'd'))
    expect(change(page('word'), page('words'))).toMatchObject({ steps: 1, removed: 0, added: 1 })
  })

  it('exchanges the whole block when its properties or its formatting differ', () => {
    expect(change(doc(block(1, 'ab')), doc(block(1, 'ab', 2)))).toMatchObject({ removed: 6, added: 6 })
    expect(change(doc(block(1, 'ab')), doc(block(1, 'ab', 0, true)))).toMatchObject({ removed: 2, added: 2 })
  })

  it('inserts, removes and moves blocks', () => {
    const [a, b, c] = [block(1, 'a'), block(2, 'b'), block(3, 'c')]
    expect(change(doc(a, c), doc(a, b, c))).toMatchObject({ removed: 0, added: b.nodeSize })
    expect(change(doc(a, b, c), doc(a, c))).toMatchObject({ removed: b.nodeSize, added: 0 })
    expect(change(doc(a, b, c), doc(c, a, b)).steps).toBe(1)
  })
})
