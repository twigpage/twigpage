import { DOC_FRAGMENT } from '@twigpage/schema/editor'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { allSuspects, repairBlocks } from '../../src/docs/repair-blocks.ts'
import { Rescue } from '../../src/docs/rescue.ts'

/**
 * The server's repairs of blocks that changes made at the same moment left in a shape the schema does not allow. Each
 * rule on its own, then through `Rescue`, which also makes what arrives late follow what a repair moved.
 */

type Child = Y.XmlElement | Y.XmlText | string

function el(name: string, attributes: Record<string, string>, children: Child[] = []): Y.XmlElement {
  const element = new Y.XmlElement(name)
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value)
  element.insert(
    0,
    children.map((child) => (typeof child === 'string' ? new Y.XmlText(child) : child)),
  )
  return element
}
const p = (text: string, name = 'paragraph') => el(name, {}, text === '' ? [] : [text])
const block = (id: string, ...parts: Y.XmlElement[]) => el('blockContainer', { id }, parts)
const group = (...blocks: Y.XmlElement[]) => el('blockGroup', {}, blocks)

function page(...blocks: Y.XmlElement[]): Y.Doc {
  const doc = new Y.Doc()
  doc.getXmlFragment(DOC_FRAGMENT).insert(0, [group(...blocks)])
  return doc
}

const xml = (doc: Y.Doc) => doc.getXmlFragment(DOC_FRAGMENT).toString()
const root = (doc: Y.Doc) => doc.getXmlFragment(DOC_FRAGMENT).get(0) as Y.XmlElement
const repairAll = (doc: Y.Doc) => repairBlocks(doc, allSuspects(doc.getXmlFragment(DOC_FRAGMENT)), 'repair')
const ids = (container: Y.XmlElement) =>
  (container.toArray() as Y.XmlElement[]).map((child) => child.getAttribute('id') ?? child.nodeName)

describe('a block with two contents', () => {
  it('keeps a word whose letters only happen to be in a word of the other one', () => {
    const doc = page(block('a', p('plan again'), p('plan an', 'heading')))
    repairAll(doc)
    expect(xml(doc)).toContain('plan an<')
    expect(xml(doc)).toContain('plan again<')
  })

  it('drops the second one if its text is within the first one', () => {
    const doc = page(block('b1', p('hello world', 'heading'), p('hello', 'bulletListItem')))
    repairAll(doc)
    expect(xml(doc)).toBe(
      '<blockgroup><blockcontainer id="b1"><heading>hello world</heading></blockcontainer></blockgroup>',
    )
  })

  it('lets the second one stay if the text of the first one is within it: one block, not two', () => {
    const doc = page(
      block('b1', p('note [1', 'heading'), p('note [1]', 'bulletListItem'), group(block('n1', p('x')))),
      block('b2', p('')),
    )
    repairAll(doc)
    expect(xml(doc)).toBe(
      '<blockgroup><blockcontainer id="b1"><bulletlistitem>note [1]</bulletlistitem><blockgroup><blockcontainer id="n1"><paragraph>x</paragraph></blockcontainer></blockgroup></blockcontainer><blockcontainer id="b2"><paragraph></paragraph></blockcontainer></blockgroup>',
    )
  })

  it('makes a block of its own of the second one if both have something of their own, right after, with a new id', () => {
    const doc = page(
      block('b1', p('hello you', 'heading'), p('hello there', 'bulletListItem'), group(block('n1', p('x')))),
    )
    repairAll(doc)
    const [first, second] = root(doc).toArray() as Y.XmlElement[]
    expect(first!.toString()).toBe(
      '<blockcontainer id="b1"><heading>hello you</heading><blockgroup><blockcontainer id="n1"><paragraph>x</paragraph></blockcontainer></blockgroup></blockcontainer>',
    )
    expect(second!.getAttribute('id')).toMatch(/^[0-9a-f-]{36}$/)
    expect(second!.toArray().map(String)).toEqual(['<bulletlistitem>hello there</bulletlistitem>'])
  })

  it('counts what is in attributes: an image has no text, but is not nothing', () => {
    const image = (url: string) => {
      const element = new Y.XmlElement('image')
      element.setAttribute('url', url)
      element.setAttribute('textAlignment', 'left')
      return element
    }
    const contents = (...parts: Y.XmlElement[]) => {
      const doc = page(block('b1', ...parts))
      repairAll(doc)
      return (root(doc).toArray() as Y.XmlElement[]).map((one) => (one.get(0) as Y.XmlElement).toString())
    }
    expect(contents(p('text'), image('one'))).toEqual([
      '<paragraph>text</paragraph>',
      '<image textAlignment="left" url="one"></image>',
    ])
    expect(contents(image('one'), p('text'))).toHaveLength(2)
    expect(contents(image('one'), image('two'))).toHaveLength(2)
    expect(contents(image('one'), image('one'))).toHaveLength(1)
    expect(contents(p(''), image('one'))).toEqual(['<image textAlignment="left" url="one"></image>'])
    expect(contents(image('one'), p(''))).toEqual(['<image textAlignment="left" url="one"></image>'])
  })

  it('puts the content in front of the group', () => {
    const doc = page(block('b1', group(block('n1', p('x'))), p('late')))
    repairAll(doc)
    expect(ids(root(doc).get(0) as Y.XmlElement)).toEqual(['paragraph', 'blockGroup'])
    expect(xml(doc)).toContain('<paragraph>late</paragraph>')
  })

  it('gives a block without content an empty paragraph', () => {
    const doc = page(block('b1', group(block('n1', p('x')))))
    repairAll(doc)
    expect(ids(root(doc).get(0) as Y.XmlElement)).toEqual(['paragraph', 'blockGroup'])
  })
})

describe('a block with two groups', () => {
  it('moves the blocks of the second group to the end of the first one', () => {
    const doc = page(block('b1', p('a'), group(block('n1', p('one'))), group(block('n2', p('two')))))
    repairAll(doc)
    const nested = (root(doc).get(0) as Y.XmlElement).get(1) as Y.XmlElement
    expect(ids(nested)).toEqual(['n1', 'n2'])
    expect((root(doc).get(0) as Y.XmlElement).length).toBe(2)
  })

  it('keeps one of two copies of the same block, the one with more text, and both if each has text of its own', () => {
    const doc = page(
      block(
        'b1',
        p('a'),
        group(block('same', p('same')), block('less', p('less')), block('own', p('mine'))),
        group(block('same', p('same')), block('less', p('less and more')), block('own', p('yours'))),
      ),
    )
    repairAll(doc)
    const nested = (root(doc).get(0) as Y.XmlElement).get(1) as Y.XmlElement
    const text = nested.toString()
    expect(text.split('>same<').length - 1).toBe(1)
    expect(text).toContain('less and more')
    expect(text).not.toContain('>less<')
    expect(text).toContain('mine')
    expect(text).toContain('yours')
    expect(new Set(ids(nested)).size).toBe(ids(nested).length)
  })
})

describe('too little left', () => {
  it('deletes an empty nested group and fills an empty page', () => {
    const doc = page(block('b1', p('a'), group()))
    repairAll(doc)
    expect(xml(doc)).toBe('<blockgroup><blockcontainer id="b1"><paragraph>a</paragraph></blockcontainer></blockgroup>')
    const empty = page()
    repairAll(empty)
    expect(root(empty).length).toBe(1)
    expect((root(empty).get(0) as Y.XmlElement).toArray().map(String)).toEqual(['<paragraph></paragraph>'])
  })

  const column = (id: string, ...blocks: Y.XmlElement[]) => el('column', { id, width: '1' }, blocks)

  it('deletes an empty column', () => {
    const doc = page(
      el('columnList', { id: 'l' }, [column('c1', block('x', p('x'))), column('c2'), column('c3', block('y', p('y')))]),
    )
    repairAll(doc)
    expect(ids(root(doc).get(0) as Y.XmlElement)).toEqual(['c1', 'c3'])
  })

  it('puts the blocks of the only column in place of the column list, and deletes one without columns', () => {
    const doc = page(
      block('a', p('before')),
      el('columnList', { id: 'l' }, [column('c1', block('x', p('x')), block('y', p('y')))]),
      el('columnList', { id: 'm' }, []),
      block('b', p('after')),
    )
    repairAll(doc)
    expect(ids(root(doc))).toEqual(['a', 'x', 'y', 'b'])
  })

  it('makes an empty paragraph of a table without rows, and gives a cell without paragraph one', () => {
    const cell = el('tableCell', {}, [])
    const doc = page(block('t', el('table', {}, [])), block('u', el('table', {}, [el('tableRow', {}, [cell])])))
    repairAll(doc)
    expect((root(doc).get(0) as Y.XmlElement).toString()).toBe(
      '<blockcontainer id="t"><paragraph></paragraph></blockcontainer>',
    )
    expect(cell.toString()).toBe('<tablecell><tableparagraph></tableparagraph></tablecell>')
  })

  it('changes nothing in a page the schema allows', () => {
    const doc = page(block('b1', p('a'), group(block('n1', p('b')))), block('b2', p('c')))
    let changed = false
    doc.on('update', () => {
      changed = true
    })
    repairAll(doc)
    expect(changed).toBe(false)
  })
})

describe('through the server', () => {
  /** A page that two people have; each changes it without knowing of the other one. */
  function twoPeople(...blocks: Y.XmlElement[]) {
    const server = page(...blocks)
    const fork = (clientID: number) => {
      const doc = new Y.Doc()
      doc.clientID = clientID
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(server))
      return doc
    }
    return { server, rescue: new Rescue(server), a: fork(101), b: fork(102) }
  }
  const changeOf = (doc: Y.Doc, change: () => void) => {
    const before = Y.encodeStateVector(doc)
    change()
    return Y.encodeStateAsUpdate(doc, before)
  }
  /** What a person does to change the type of a block: a new content element with the same text. */
  const setType = (doc: Y.Doc, name: string) => () => {
    const container = root(doc).get(0) as Y.XmlElement
    const text = (container.get(0) as Y.XmlElement).get(0)!.toString()
    container.delete(0, 1)
    container.insert(0, [el(name, {}, [text])])
  }

  it('repairs right after the update that made two contents, and words typed late follow', () => {
    const { server, rescue, a, b } = twoPeople(block('b1', p('hello')), block('b2', p('next')))
    const fromA = changeOf(a, setType(a, 'heading'))
    const fromB = changeOf(b, setType(b, 'bulletListItem'))
    // b goes on typing into its list item before it hears of anything.
    const typed = changeOf(b, () => {
      const text = ((root(b).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText
      text.insert(text.length, ' and more')
    })
    rescue.apply(fromA, 'a')
    rescue.apply(fromB, 'b')
    const repaired = xml(server)
    expect(repaired.match(/<heading>/g)?.length).toBe(1)
    expect(repaired).not.toContain('bulletlistitem')
    const { strays } = rescue.apply(typed, 'b')
    expect(strays).toEqual([])
    expect(xml(server)).toContain('hello and more')
  })

  it('repairs a loaded page', () => {
    const doc = page(block('b1', p('a', 'heading'), p('b', 'quote')))
    new Rescue(doc).repairAll(doc.getXmlFragment(DOC_FRAGMENT), 'load')
    expect(root(doc).length).toBe(2)
    expect(xml(doc)).toContain('<quote>b</quote>')
  })

  it('repairs a column list from which two people each removed one of three columns', () => {
    const column = (id: string, text: string) => el('column', { id, width: '1' }, [block(`${id}b`, p(text))])
    const { server, rescue, a, b } = twoPeople(
      el('columnList', { id: 'l' }, [column('c1', 'one'), column('c2', 'two'), column('c3', 'three')]),
    )
    const fromA = changeOf(a, () => (root(a).get(0) as Y.XmlElement).delete(0, 1))
    const fromB = changeOf(b, () => (root(b).get(0) as Y.XmlElement).delete(1, 1))
    rescue.apply(fromA, 'a')
    rescue.apply(fromB, 'b')
    expect(ids(root(server))).toEqual(['c3b'])
  })
})

describe('a repair is complete', () => {
  /** A second repair of the whole page has nothing to do. */
  const expectComplete = (doc: Y.Doc) => {
    const before = Y.encodeStateVector(doc)
    expect(repairAll(doc)).toEqual([])
    expect(Y.encodeStateVector(doc)).toEqual(before)
  }

  it('repairs a broken block that a column list without its other columns carries out', () => {
    const column = (...blocks: Y.XmlElement[]) => el('column', {}, blocks)
    // The list comes first in the work list, the block in its only column later: by then that block is a copy.
    const doc = page(
      el('columnList', {}, [column(block('c1', p('left'), p('left and more', 'heading')))]),
      block('after', p('after')),
    )
    const fragment = doc.getXmlFragment(DOC_FRAGMENT)
    const suspects = [...allSuspects(fragment)].sort(
      (a, b) => (a.nodeName === 'columnList' ? -1 : 0) - (b.nodeName === 'columnList' ? -1 : 0),
    )
    repairBlocks(doc, suspects, 'repair')
    expect(xml(doc)).not.toContain('columnlist')
    expect(xml(doc)).toContain('<heading>left and more</heading>')
    expectComplete(doc)
  })

  it('repairs a broken block that moves to another group, and one moved into a block of its own', () => {
    const doc = page(
      block('a', p('a'), group(block('x', p('x'))), group(block('y', p('y'), group(), group(block('y1', p('y1')))))),
      block('b', p('one'), p('two', 'heading'), group(block('b1', p('b1')), block('b2', p('b2'), p('b2 more')))),
    )
    repairAll(doc)
    expectComplete(doc)
    expect(xml(doc)).toContain('y1')
    expect(xml(doc)).toContain('b2 more')
  })
})

describe('the cost of a repair grows with the page, not with its square', () => {
  // Generous limits: before, these took 5 s and 22 s; the host may be busy.
  it('deletes many empty columns', () => {
    const columns = Array.from({ length: 20_000 }, () => el('column', {}))
    const doc = page(el('columnList', {}, columns), block('after', p('after')))
    const started = performance.now()
    repairAll(doc)
    expect(performance.now() - started).toBeLessThan(2000)
    expect(xml(doc)).toBe(
      '<blockgroup><blockcontainer id="after"><paragraph>after</paragraph></blockcontainer></blockgroup>',
    )
  })

  it('merges two long groups', () => {
    const blocks = (prefix: string) =>
      Array.from({ length: 10_000 }, (_, i) => block(`${prefix}${i}`, p(`${prefix} ${i}`)))
    const doc = page(block('two', p('two'), group(...blocks('a')), group(...blocks('b'))))
    const started = performance.now()
    repairAll(doc)
    expect(performance.now() - started).toBeLessThan(4000)
    const kept = ((root(doc).get(0) as Y.XmlElement).get(1) as Y.XmlElement).length
    expect(kept).toBe(20_000)
  })
})
