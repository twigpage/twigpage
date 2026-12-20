import { DOC_FRAGMENT } from '@twigpage/schema/editor'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { Rescue } from '../../src/docs/rescue.ts'

/**
 * Hand-made updates that a signed-in browser can send, each of which used to hold the shared server process for
 * seconds. The limits are generous (the host may be busy): before, each took several times as long.
 */

const el = (name: string, attributes: Record<string, string>, children: (Y.XmlElement | Y.XmlText)[] = []) => {
  const element = new Y.XmlElement(name)
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value)
  if (children.length > 0) element.insert(0, children)
  return element
}
const block = (id: string, text: string) => el('blockContainer', { id }, [el('paragraph', {}, [new Y.XmlText(text)])])
const groupOf = (doc: Y.Doc) => doc.getXmlFragment(DOC_FRAGMENT).get(0) as Y.XmlElement

/** A server document with these blocks, and a browser's copy of it. */
function setup(...blocks: Y.XmlElement[]) {
  const author = new Y.Doc()
  const group = el('blockGroup', {})
  author.getXmlFragment(DOC_FRAGMENT).insert(0, [group])
  group.insert(0, blocks)
  const server = new Y.Doc()
  const rescue = new Rescue(server)
  rescue.apply(Y.encodeStateAsUpdate(author), 'load')
  const browser = () => {
    const copy = new Y.Doc()
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(server))
    return copy
  }
  /** What the browser does, applied to the server; returns the time `Rescue.apply` took. */
  const send = (copy: Y.Doc, change: (group: Y.XmlElement) => void): number => {
    const before = Y.encodeStateVector(server)
    copy.transact(() => change(groupOf(copy)))
    const update = Y.encodeStateAsUpdate(copy, before)
    const started = performance.now()
    rescue.apply(update, 'browser')
    return performance.now() - started
  }
  return { server, browser, send }
}

/** Moves the block at `from` to the start of the page, as the editor does: deleted and written again. */
const moveToStart = (group: Y.XmlElement, from: number) => {
  const copy = (group.get(from) as Y.XmlElement).clone()
  group.delete(from, 1)
  group.insert(0, [copy])
}

describe('cost of hostile updates', () => {
  it('rewrites a long text with many near matches (align)', () => {
    const words = 'a '.repeat(100_000)
    const page = setup(block('long', `${words}b`))
    // Before: about 11 s (`lastIndexOf` with many near matches).
    const ms = page.send(page.browser(), (group) => {
      group.delete(0, 1)
      group.insert(0, [block('long', `c ${words}b${' a'.repeat(200_000)}`)])
    })
    expect(ms).toBeLessThan(2000)
  })

  it('moves a block with many texts in which letters were deleted', () => {
    const texts = 30_000
    const parts: (Y.XmlElement | Y.XmlText)[] = []
    for (let i = 0; i < texts; i++) parts.push(new Y.XmlText(`w${i}z`), el('mention', { user: `u${i}` }))
    const page = setup(block('a', 'first'), el('blockContainer', { id: 'wide' }, [el('paragraph', {}, parts)]))
    page.send(page.browser(), (group) => {
      const paragraph = (group.get(1) as Y.XmlElement).get(0) as Y.XmlElement
      for (const part of paragraph.toArray()) if (part instanceof Y.XmlText) part.delete(part.length - 1, 1)
    })
    // Before: each deleted text looked at every deleted letter of the block (about 9 s for this one).
    const ms = page.send(page.browser(), (group) => moveToStart(group, 1))
    expect(ms).toBeLessThan(5000)
    expect((groupOf(page.server).get(0) as Y.XmlElement).getAttribute('id')).toBe('wide')
  })

  it('takes blocks nested as deep as a page may be', () => {
    const page = setup(block('top', 'top'))
    // 250 block levels: 500 levels of elements, just below MAX_DOC_DEPTH. Before, the repair looked at each level for
    // each level (quadratic); at 4,000 levels that was 1.4 s.
    const ms = page.send(page.browser(), (group) => {
      let container = group.get(0) as Y.XmlElement
      for (let level = 1; level < 250; level++) {
        const inner = el('blockGroup', {})
        container.insert(container.length, [inner])
        container = block(`n${level}`, 't')
        inner.insert(0, [container])
      }
    })
    expect(ms).toBeLessThan(1000)
    // And again after a move of the top block, which makes the server follow all of it.
    const moved = page.send(page.browser(), (group) => {
      group.insert(0, [block('second', 'second')])
      moveToStart(group, 1)
    })
    expect(moved).toBeLessThan(1000)
  })

  it('moves one block hundreds of times, then takes what a tab offline since before typed and deleted in it', () => {
    const page = setup(block('a', 'first'), block('m', 'the moved block'), block('z', 'last'))
    const offline = page.browser()
    const mover = page.browser()
    // Each update carries all deletions its author knows, as a sync after a reconnect does. Before, every one of them
    // was followed along all moves again: 500 moves took over a minute.
    const started = performance.now()
    for (let move = 0; move < 600; move++)
      page.send(mover, (group) => {
        const at = group.toArray().findIndex((one) => (one as Y.XmlElement).getAttribute('id') === 'm')
        const copy = (group.get(at) as Y.XmlElement).clone()
        group.delete(at, 1)
        group.insert(at === 0 ? 2 : 0, [copy])
      })
    expect(performance.now() - started).toBeLessThan(10_000)
    page.send(offline, (group) => {
      const text = ((group.get(1) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText
      text.insert(3, ' late')
      text.delete(0, 1)
    })
    const texts = groupOf(page.server)
      .toArray()
      .map((one) => ((one as Y.XmlElement).get(0) as Y.XmlElement).toString().replace(/<[^>]*>/g, ''))
    expect(texts).toContain('he late moved block')
  })
})
