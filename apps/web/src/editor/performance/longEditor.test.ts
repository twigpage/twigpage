import { BlockNoteEditor, type ExtensionFactoryInstance } from '@blocknote/core'
import { EDITOR_SCHEMA_OPTIONS, type TwigpagePartialBlock } from '@twigpage/schema/editor'
import { DecorationSet } from 'prosemirror-view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as highlighter from '../blocks/code/highlighter.ts'
import { codeColoursExtension } from '../blocks/code/highlightPlugin.ts'
import { type BrowserEditor, browserSchema } from '../schema.ts'
import { listRolesExtension } from './listRoles.ts'
import { longPageExtension } from './longPage.ts'

const open: BrowserEditor[] = []

function editorWith(blocks: TwigpagePartialBlock[], extensions: ExtensionFactoryInstance[]): BrowserEditor {
  const editor = BlockNoteEditor.create({
    ...EDITOR_SCHEMA_OPTIONS,
    schema: browserSchema,
    extensions,
    disableExtensions: ['listAccessibility'],
    initialContent: blocks,
  } as never) as unknown as BrowserEditor
  const element = document.createElement('div')
  document.body.append(element)
  open.push(editor)
  editor.mount(element)
  return editor
}

afterEach(() => {
  for (const editor of open.splice(0)) editor.unmount()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const paragraph = (id: string): TwigpagePartialBlock => ({ id, type: 'paragraph', content: id })
const bullet = (id: string, children: TwigpagePartialBlock[] = []): TwigpagePartialBlock => ({
  id,
  type: 'bulletListItem',
  content: id,
  children,
})

function type(editor: BrowserEditor, blockId: string, text: string): void {
  editor.setTextCursorPosition(blockId, 'end')
  editor.prosemirrorView.dispatch(editor.prosemirrorState.tr.insertText(text))
}

describe('lists for screen readers', () => {
  const outer = (editor: BrowserEditor, id: string) =>
    editor.prosemirrorView.dom.querySelector(`.bn-block-outer[data-id="${id}"]`)!
  /** The lists of the page, each as the texts of its items. */
  const lists = (editor: BrowserEditor) =>
    [...editor.prosemirrorView.dom.querySelectorAll('[role="list"]')].map((list) => {
      const own = list.querySelector(':scope > [role="listitem"]')
      const owned = (list.getAttribute('aria-owns') ?? '').split(' ').filter(Boolean)
      return [own, ...owned.map((id) => document.getElementById(id))].map((item) =>
        item?.closest('[data-id]')?.getAttribute('data-id'),
      )
    })
  const start = () => [paragraph('p1'), bullet('a'), bullet('b'), bullet('c'), paragraph('p2'), bullet('d')]

  it('makes the first item the list that owns the others', () => {
    const editor = editorWith(start(), [listRolesExtension()])
    expect(lists(editor)).toEqual([['a', 'b', 'c'], ['d']])
    expect(outer(editor, 'p1').hasAttribute('role')).toBe(false)
  })

  it('follows every kind of change', () => {
    const editor = editorWith(start(), [listRolesExtension()])
    editor.updateBlock('b', { type: 'paragraph' })
    expect(lists(editor)).toEqual([['a'], ['c'], ['d']])
    editor.updateBlock('b', { type: 'bulletListItem' })
    expect(lists(editor)).toEqual([['a', 'b', 'c'], ['d']])
    editor.removeBlocks(['a'])
    expect(lists(editor)).toEqual([['b', 'c'], ['d']])
    editor.removeBlocks(['p2'])
    expect(lists(editor)).toEqual([['b', 'c', 'd']])
    editor.insertBlocks([paragraph('new')], 'b', 'after')
    expect(lists(editor)).toEqual([['b'], ['c', 'd']])
    editor.undo()
    expect(lists(editor)).toEqual([['b', 'c', 'd']])
  })

  it('treats lists of different kinds and nested lists as lists of their own', () => {
    const editor = editorWith(
      [bullet('a', [bullet('a1'), bullet('a2')]), { id: 'n', type: 'numberedListItem', content: 'n' }, bullet('b')],
      [listRolesExtension()],
    )
    expect(lists(editor)).toEqual(expect.arrayContaining([['a'], ['a1', 'a2'], ['n'], ['b']]))
    expect(lists(editor)).toHaveLength(4)
  })

  it('writes nothing while somebody types', async () => {
    const editor = editorWith(start(), [listRolesExtension()])
    const written: string[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records) written.push(record.attributeName ?? '')
    })
    observer.observe(editor.prosemirrorView.dom, {
      subtree: true,
      attributes: true,
      attributeFilter: ['role', 'id', 'aria-owns'],
    })
    for (const key of 'typing') type(editor, 'b', key)
    await Promise.resolve()
    expect(written).toEqual([])
    expect(lists(editor)).toEqual([['a', 'b', 'c'], ['d']])
    observer.disconnect()
  })

  it('gives two editors of one page different ids', () => {
    const [first, second] = [0, 1].map(() => editorWith([bullet('a'), bullet('b')], [listRolesExtension()]))
    const ids = [first!, second!].map((editor) => outer(editor, 'a').getAttribute('aria-owns'))
    expect(ids[0]).not.toBe(ids[1])
  })
})

describe('colours of code', () => {
  const code = (id: string, text: string): TwigpagePartialBlock => ({
    id,
    type: 'codeBlock',
    props: { language: 'javascript' },
    content: text,
  })
  const coloured = (editor: BrowserEditor, id: string) =>
    [...editor.prosemirrorView.dom.querySelectorAll(`[data-id="${id}"] code .shiki`)].map((token) => token.textContent)

  it('reads only the block that changed again', async () => {
    const editor = editorWith(
      [code('one', 'const a = 1'), paragraph('p'), code('two', 'let b = 2')],
      [codeColoursExtension],
    )
    await vi.waitFor(() => expect(coloured(editor, 'two').length).toBeGreaterThan(1), { timeout: 10_000 })
    expect(coloured(editor, 'one').length).toBeGreaterThan(1)
    const read = vi.spyOn(highlighter, 'highlight')
    type(editor, 'p', 'x')
    expect(read).not.toHaveBeenCalled()
    type(editor, 'two', '3')
    expect(coloured(editor, 'two').join('')).toContain('23')
    expect(coloured(editor, 'one').length).toBeGreaterThan(1)
  })

  it('keeps the colours when text in front of the code changes, and drops them with the language', async () => {
    const editor = editorWith([paragraph('p'), code('one', 'const a = 1')], [codeColoursExtension])
    await vi.waitFor(() => expect(coloured(editor, 'one').length).toBeGreaterThan(1), { timeout: 10_000 })
    const before = coloured(editor, 'one')
    type(editor, 'p', 'more text')
    expect(coloured(editor, 'one')).toEqual(before)
    editor.updateBlock('one', { props: { language: 'text' } })
    await vi.waitFor(() => expect(coloured(editor, 'one')).toEqual([]))
  })
})

describe('blocks of plain elements', () => {
  it('are built once and not again and again because of what they write into the page themselves', async () => {
    // Like in a browser, blocks learn that they are in the window only after they were built.
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private readonly report: (entries: { target: Element; isIntersecting: boolean }[]) => void
        constructor(report: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
          this.report = report
        }
        observe(target: Element) {
          setTimeout(() => this.report([{ target, isIntersecting: true }]), 5)
        }
        unobserve() {}
      },
    )
    const editor = editorWith(
      [
        paragraph('p'),
        { id: 'code', type: 'codeBlock', props: { language: 'javascript' }, content: 'const a = 1' },
        { id: 'callout', type: 'callout', props: { backgroundColor: 'blue' }, content: 'Hint' },
      ],
      [codeColoursExtension],
    )
    const root = editor.prosemirrorView.dom
    const parts = () => ['.tp-code', '.tp-callout-box'].map((selector) => root.querySelector(selector))
    const first = parts()
    await vi.waitFor(() => expect(root.querySelectorAll('code .shiki').length).toBeGreaterThan(1), { timeout: 10_000 })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(parts()).toEqual(first)
    expect(parts().every((part, i) => part === first[i])).toBe(true)
    expect(root.querySelectorAll('[data-tp-callout]')).toHaveLength(1)

    editor.updateBlock('code', { props: { language: 'python' } })
    editor.updateBlock('callout', { props: { backgroundColor: 'red' } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(parts().every((part, i) => part === first[i])).toBe(true)
    expect(root.querySelectorAll('[data-tp-callout]')).toHaveLength(1)
  })
})

describe('long pages', () => {
  it('are marked as long from 100 blocks on', async () => {
    const editor = editorWith(
      Array.from({ length: 99 }, (_, i) => paragraph(`p${i}`)),
      [longPageExtension],
    )
    const root = editor.prosemirrorView.dom
    await Promise.resolve()
    expect(root.hasAttribute('data-tp-long')).toBe(false)
    editor.insertBlocks([paragraph('one more')], 'p3', 'after')
    expect(root.hasAttribute('data-tp-long')).toBe(true)
    editor.removeBlocks(['p5'])
    expect(root.hasAttribute('data-tp-long')).toBe(false)
  })

  it('have no extension that puts a decoration on every block', () => {
    const editor = editorWith(
      Array.from({ length: 200 }, (_, i) => bullet(`b${i}`)),
      [codeColoursExtension, listRolesExtension(), longPageExtension],
    )
    const { prosemirrorState: state, prosemirrorView: view } = editor
    const decorated = state.plugins.reduce((sum, plugin) => {
      const set = plugin.props.decorations?.call(plugin, state)
      return sum + (set instanceof DecorationSet ? set.find().length : 0)
    }, 0)
    expect(view.dom.querySelectorAll('.bn-block-content')).toHaveLength(200)
    // ProseMirror compares every decoration of a level with every block on it.
    expect(decorated).toBeLessThan(20)
  })
})
