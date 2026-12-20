import { MAX_BLOCK_DEPTH } from '@twigpage/schema/api'
import { DOC_FRAGMENT, MAX_DOC_DEPTH, MAX_EDITOR_DEPTH } from '@twigpage/schema/editor'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { isTooDeep } from '../../src/docs/depth.ts'

/**
 * How deep an update would nest a page, found before it is applied (`depth.ts`). The page's own group is level 1.
 */

function page(): Y.Doc {
  const doc = new Y.Doc()
  const container = new Y.XmlElement('blockContainer')
  container.setAttribute('id', 'b0')
  const paragraph = new Y.XmlElement('paragraph')
  container.insert(0, [paragraph])
  paragraph.insert(0, [new Y.XmlText('hello')])
  const group = new Y.XmlElement('blockGroup')
  doc.getXmlFragment(DOC_FRAGMENT).insert(0, [group])
  group.insert(0, [container])
  return doc
}

const copyOf = (doc: Y.Doc) => {
  const copy = new Y.Doc()
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc))
  return copy
}

/** What `change` does to a copy of `doc`, as an update. */
function updateOf(doc: Y.Doc, change: (copy: Y.Doc) => void): Uint8Array {
  const copy = copyOf(doc)
  const before = Y.encodeStateVector(copy)
  copy.transact(() => change(copy))
  return Y.encodeStateAsUpdate(copy, before)
}

const groupOf = (doc: Y.Doc) => doc.getXmlFragment(DOC_FRAGMENT).get(0) as Y.XmlElement

/** The deepest paragraph that `nest` wrote into the first block. */
function deepestOf(doc: Y.Doc): Y.XmlElement {
  let at = (groupOf(doc).get(0) as Y.XmlElement).get(0) as Y.XmlElement
  for (let last = at.get(at.length - 1); last instanceof Y.XmlElement; last = at.get(at.length - 1)) at = last
  return at
}

/** Nests `levels` paragraphs into the first block, one level at a time as an editor would. Returns the deepest. */
function nest(doc: Y.Doc, levels: number, from?: Y.XmlElement): Y.XmlElement {
  let at = from ?? ((groupOf(doc).get(0) as Y.XmlElement).get(0) as Y.XmlElement)
  for (let level = 0; level < levels; level++) {
    const inner = new Y.XmlElement('paragraph')
    at.insert(at.length, [inner])
    at = inner
  }
  return at
}

/** Depth of an element: the page's own group is level 1. */
interface Nested {
  _item: Y.Item | null
}
const depthOf = (type: Nested) => {
  let depth = 0
  for (let at = type; at._item; at = at._item.parent as unknown as Nested) depth++
  return depth
}

describe('depth of an update', () => {
  it('lets typing through without decoding more than the update', () => {
    const doc = page()
    const typing = updateOf(doc, (copy) => {
      const text = ((groupOf(copy).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText
      text.insert(5, ' world')
    })
    expect(isTooDeep(doc, typing, 1)).toBe(false)
  })

  it('counts levels from the page, including those already there', () => {
    const doc = page()
    // The paragraph of b0 is at level 3, its text at 4.
    const update = updateOf(doc, (copy) => nest(copy, 10))
    expect(isTooDeep(doc, update, 13)).toBe(false)
    expect(isTooDeep(doc, update, 12)).toBe(true)
    Y.applyUpdate(doc, update)
    const deeper = updateOf(doc, (copy) => {
      const deepest = deepestOf(copy)
      expect(depthOf(deepest)).toBe(13)
      nest(copy, 1, deepest)
    })
    expect(isTooDeep(doc, deeper, 14)).toBe(false)
    expect(isTooDeep(doc, deeper, 13)).toBe(true)
  })

  it('finds an element next to an old one, whose update names no parent', () => {
    const doc = page()
    Y.applyUpdate(
      doc,
      updateOf(doc, (copy) => nest(copy, 5)),
    )
    const update = updateOf(doc, (copy) => {
      const deepest = deepestOf(copy)
      const parent = deepest.parent as Y.XmlElement
      // Beside the deepest paragraph (level 8), and one level into the new one.
      const beside = new Y.XmlElement('paragraph')
      parent.insert(parent.length, [beside])
      beside.insert(0, [new Y.XmlElement('paragraph')])
    })
    expect(isTooDeep(doc, update, 9)).toBe(false)
    expect(isTooDeep(doc, update, 8)).toBe(true)
  })

  it('counts what Yjs keeps back until the update it builds on arrives', () => {
    const doc = page()
    const author = copyOf(doc)
    const first = updateOf(author, (copy) => nest(copy, 1))
    Y.applyUpdate(author, first)
    const second = updateOf(author, (copy) => nest(copy, 600))
    // The second one arrives first. Where it goes is not known yet, but it is 600 levels deep wherever that is.
    expect(isTooDeep(doc, second, MAX_DOC_DEPTH)).toBe(true)
    Y.applyUpdate(doc, second)
    expect(doc.store.pendingStructs).not.toBeNull()
    // The small one that completes it is refused for what it completes.
    expect(isTooDeep(doc, first, MAX_DOC_DEPTH)).toBe(true)
  })

  it('takes a long update without recursion', () => {
    const doc = page()
    const update = updateOf(doc, (copy) => nest(copy, 20_000))
    const started = performance.now()
    expect(isTooDeep(doc, update, MAX_DOC_DEPTH)).toBe(true)
    expect(performance.now() - started).toBeLessThan(2000)
  })

  it('allows the deepest page the API and the editor make, with room to spare', () => {
    // Blocks nested MAX_BLOCK_DEPTH deep, the deepest one with a table: 2 levels per block and 5 for the table.
    expect(2 * MAX_BLOCK_DEPTH + 5).toBeLessThanOrEqual(MAX_EDITOR_DEPTH)
    expect(2 * MAX_EDITOR_DEPTH).toBeLessThan(MAX_DOC_DEPTH)
    const doc = page()
    const update = updateOf(doc, (copy) => {
      let container = groupOf(copy).get(0) as Y.XmlElement
      for (let level = 2; level <= MAX_BLOCK_DEPTH; level++) {
        const group = new Y.XmlElement('blockGroup')
        container.insert(container.length, [group])
        const inner = new Y.XmlElement('blockContainer')
        inner.setAttribute('id', `b${level}`)
        group.insert(0, [inner])
        container = inner
      }
      const table = new Y.XmlElement('table')
      container.insert(0, [table])
      const row = new Y.XmlElement('tableRow')
      table.insert(0, [row])
      const cell = new Y.XmlElement('tableCell')
      row.insert(0, [cell])
      const line = new Y.XmlElement('tableParagraph')
      cell.insert(0, [line])
      line.insert(0, [new Y.XmlText('deep')])
      expect(depthOf(line.get(0) as Y.XmlText)).toBe(2 * MAX_BLOCK_DEPTH + 5)
    })
    expect(isTooDeep(doc, update, MAX_EDITOR_DEPTH)).toBe(false)
  })
})
