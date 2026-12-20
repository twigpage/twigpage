import { BlockNoteEditor } from '@blocknote/core'
import { EDITOR_SCHEMA_OPTIONS } from '@twigpage/schema/editor'
import { EditorState, type Transaction } from 'prosemirror-state'
import { describe, expect, it, vi } from 'vitest'
import { browserSchema } from '../../schema.ts'
import { type FindState, findKey, findMatches, findPlugin } from '../find/findPlugin.ts'

const USER = '0b7f2c1e-8d4a-4c3b-9e2f-1a2b3c4d5e6f'

const create = () => BlockNoteEditor.create({ ...EDITOR_SCHEMA_OPTIONS, schema: browserSchema })

function docWith(blocks: Parameters<ReturnType<typeof create>['replaceBlocks']>[1]) {
  const editor = create()
  editor.replaceBlocks(editor.document, blocks)
  return editor.prosemirrorState.doc
}

const textAt = (doc: ReturnType<typeof docWith>, from: number, to: number) => doc.textBetween(from, to)

describe('find in page', () => {
  it('finds every occurrence, ignoring case, at the right positions', () => {
    const doc = docWith([
      { type: 'paragraph', content: 'Release notes for the release' },
      { type: 'heading', content: 'RELEASE plan' },
    ])
    const matches = findMatches(doc, 'release')
    expect(matches).toHaveLength(3)
    for (const match of matches) expect(textAt(doc, match.from, match.to).toLowerCase()).toBe('release')
  })

  it('finds text across styles but not across blocks', () => {
    const doc = docWith([
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'bo', styles: { bold: true } },
          { type: 'text', text: 'ld', styles: {} },
        ],
      },
      { type: 'paragraph', content: 'ab' },
      { type: 'paragraph', content: 'cd' },
    ])
    expect(findMatches(doc, 'bold')).toHaveLength(1)
    expect(findMatches(doc, 'bc')).toHaveLength(0)
  })

  it('keeps positions right after a mention', () => {
    const doc = docWith([
      { type: 'paragraph', content: [{ type: 'userMention', props: { userId: USER } }, ' says hello'] },
    ])
    const [match] = findMatches(doc, 'hello')
    expect(match).toBeDefined()
    expect(textAt(doc, match!.from, match!.to)).toBe('hello')
  })

  it('finds nothing for an empty query', () => {
    expect(findMatches(docWith([{ type: 'paragraph', content: 'x' }]), '')).toEqual([])
  })
})

describe('find while the page changes', () => {
  const texts = ['the first and the second', 'nothing here', 'The end', 'aaaa']
  const start = (query: string, current = 0) => {
    const doc = docWith(texts.map((content) => ({ type: 'paragraph', content })))
    const state = EditorState.create({ doc, plugins: [findPlugin] })
    return state.apply(state.tr.setMeta(findKey, { query, current }))
  }
  const found = (state: EditorState): FindState => findKey.getState(state)!

  /** What following the changes gives must be what a new search would give. */
  function expectRight(state: EditorState): void {
    const { matches, marks, current, query } = found(state)
    expect(matches).toEqual(findMatches(state.doc, query))
    const places = marks.find().map(({ from, to }) => `${from}-${to}`)
    expect(places.sort()).toEqual(matches.map(({ from, to }) => `${from}-${to}`).sort())
    const isCurrent = (mark: unknown) =>
      (mark as { type: { attrs: { class: string } } }).type.attrs.class.includes('tp-find-current')
    const marked = marks.find().filter(isCurrent)
    expect(marked.map((mark) => mark.from)).toEqual(current === -1 ? [] : [matches[current]!.from])
  }
  const change = (state: EditorState, edit: (tr: Transaction) => Transaction) => {
    const next = state.apply(edit(state.tr))
    expectRight(next)
    return next
  }
  const at = (state: EditorState, text: string) => findMatches(state.doc, text)[0]!

  it('keeps the same match when others appear and disappear in front of it', () => {
    let state = start('the', 2)
    const place = () => found(state).matches[found(state).current]!
    expect(textAt(state.doc, place().from, place().to)).toBe('The')
    state = change(state, (tr) => tr.insertText(' the', at(state, 'nothing').from))
    expect(found(state).current).toBe(3)
    expect(textAt(state.doc, place().from, place().to)).toBe('The')
    state = change(state, (tr) => tr.delete(at(state, 'the first').from, at(state, 'the first').to))
    expect(found(state).current).toBe(2)
    expect(textAt(state.doc, place().from, place().to)).toBe('The')
  })

  it('chooses another match when the current one is gone', () => {
    const state = start('the', 2)
    const next = change(state, (tr) => tr.delete(at(state, 'the end').from, at(state, 'the end').to))
    expect(found(next).current).toBe(1)
  })

  it('marks matches that touch each other one by one', () => {
    let state = start('aa')
    expect(found(state).matches).toHaveLength(2)
    for (const current of [1, 0, 1]) state = change(state, (tr) => tr.setMeta(findKey, { current }))
    change(state, (tr) => tr.insertText('a', at(state, 'aaaa').from))
  })

  it('reads only the block that changed', () => {
    const state = start('the')
    const place = at(state, 'second').to
    const read = vi.spyOn(String.prototype, 'toLocaleLowerCase')
    const next = state.apply(state.tr.insertText('x', place))
    // Once for the query, once for the text of the block.
    expect(read).toHaveBeenCalledTimes(2)
    read.mockRestore()
    expectRight(next)
  })
})
