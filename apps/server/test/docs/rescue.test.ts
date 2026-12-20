import { browserClientId } from '@twigpage/schema/editor'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { LostWords, Rescue, type Stray } from '../../src/docs/rescue.ts'

/**
 * Several people with slow connections change the same page, here without a server: each has a copy, and what they do
 * reaches the page later, in order. Every word they type must end on the page or among the strays of the page.
 */

const seed = Number(process.env['FC_SEED'] ?? Date.now() % 2 ** 31)
console.log(`docs rescue seed: ${seed} (repeat with FC_SEED=${seed})`)

interface Block {
  id: string
  type?: string
  text: string
  children?: Block[]
}

const element = (name: string, attributes: Record<string, string>, children: (Y.XmlElement | Y.XmlText)[]) => {
  const result = new Y.XmlElement(name)
  for (const [key, value] of Object.entries(attributes)) result.setAttribute(key, value)
  result.insert(0, children)
  return result
}
const toElement = ({ id, type = 'paragraph', text, children = [] }: Block): Y.XmlElement =>
  element('blockContainer', { id }, [
    element(type, { color: 'default' }, text === '' ? [] : [new Y.XmlText(text)]),
    ...(children.length > 0 ? [element('blockGroup', {}, children.map(toElement))] : []),
  ])
/** Until the repair arrives, a block can have two contents. */
const nestedIn = (container: Y.XmlElement) =>
  (container.toArray() as Y.XmlElement[]).find(({ nodeName }) => nodeName === 'blockGroup')
const toBlock = (container: Y.XmlElement): Block => {
  const content = container.get(0) as Y.XmlElement
  const group = nestedIn(container)
  return {
    id: container.getAttribute('id')!,
    type: content!.nodeName,
    text: content!
      .toArray()
      .flatMap((node) =>
        node instanceof Y.XmlText ? (node.toDelta() as { insert: string }[]).map((x) => x.insert) : '@',
      )
      .join(''),
    children: group ? (group.toArray() as Y.XmlElement[]).map(toBlock) : [],
  }
}
const groupOf = (doc: Y.Doc) => doc.getXmlFragment('document').get(0) as Y.XmlElement
const blocksOf = (doc: Y.Doc) => (groupOf(doc).toArray() as Y.XmlElement[]).map(toBlock)
const textsOf = (doc: Y.Doc) => Object.fromEntries(blocksOf(doc).map(({ id, text }) => [id, text]))

function containers(doc: Y.Doc): Y.XmlElement[] {
  const within = (group: Y.XmlElement): Y.XmlElement[] =>
    (group.toArray() as Y.XmlElement[]).flatMap((container) => {
      const inner = nestedIn(container)
      return [container, ...(inner ? within(inner) : [])]
    })
  return within(groupOf(doc))
}
const find = (doc: Y.Doc, id: string) => containers(doc).find((one) => one.getAttribute('id') === id)

/** What an editor does to the document. */
const write = (doc: Y.Doc, id: string, at: number, text: string, attributes?: Record<string, object>) => {
  const content = find(doc, id)!.get(0) as Y.XmlElement
  if (content.length === 0) content.insert(0, [new Y.XmlText()])
  const node = content.get(0) as Y.XmlText
  node.insert(Math.min(at, node.length), text, attributes)
}
const erase = (doc: Y.Doc, id: string, at: number, length: number) => {
  const node = (find(doc, id)!.get(0) as Y.XmlElement).get(0)
  if (node instanceof Y.XmlText && at < node.length) node.delete(at, Math.min(length, node.length - at))
}
const remove = (doc: Y.Doc, id: string) => {
  const container = find(doc, id)!
  const group = container.parent as Y.XmlElement
  // An editor leaves no empty groups.
  if (group.length === 1 && group !== groupOf(doc)) (group.parent as Y.XmlElement).delete(1)
  else group.delete(group.toArray().indexOf(container))
}
const move = (doc: Y.Doc, id: string, to: number, change: (block: Block) => Block = (block) => block) =>
  doc.transact(() => {
    const block = change(toBlock(find(doc, id)!))
    remove(doc, id)
    groupOf(doc).insert(Math.min(to, groupOf(doc).length), [toElement(block)])
  })

/** Changes the type of a block the way an editor does it: the block stays, its content is another element. */
const turn = (doc: Y.Doc, id: string, type: string) =>
  doc.transact(() => {
    const container = find(doc, id)!
    const { text } = toBlock(container)
    container.delete(0)
    container.insert(0, [element(type, { color: 'default' }, text === '' ? [] : [new Y.XmlText(text)])])
  })

class Page {
  readonly doc = new Y.Doc()
  readonly rescue = new Rescue(this.doc)
  readonly words = new LostWords()
  readonly strays: Stray[] = []
  readonly people: { doc: Y.Doc; sent: Uint8Array[]; coming: Uint8Array[]; undo: Y.UndoManager }[]

  constructor(people: number, blocks: Block[]) {
    this.doc.getXmlFragment('document').insert(0, [element('blockGroup', {}, blocks.map(toElement))])
    const start = Y.encodeStateAsUpdate(this.doc)
    this.people = Array.from({ length: people }, () => {
      const doc = new Y.Doc()
      doc.clientID = browserClientId()
      Y.applyUpdate(doc, start, 'server')
      const undo = new Y.UndoManager(doc.getXmlFragment('document'), { captureTimeout: 0 })
      const person = { doc, sent: [] as Uint8Array[], coming: [] as Uint8Array[], undo }
      person.doc.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin !== 'server') person.sent.push(update)
      })
      return person
    })
    this.doc.on('update', (update: Uint8Array) => {
      for (const person of this.people) person.coming.push(update)
    })
  }
  /** What a person did reaches the page. */
  arrive(index: number, count = Number.POSITIVE_INFINITY): void {
    for (const update of this.people[index]!.sent.splice(0, count)) {
      const { strays } = this.rescue.apply(update, index, { isStep: true })
      this.strays.push(...strays)
      this.words.add(strays)
    }
  }
  /** What happened on the page reaches a person. */
  show(index: number, count = Number.POSITIVE_INFINITY): void {
    const { doc, coming } = this.people[index]!
    for (const update of coming.splice(0, count)) Y.applyUpdate(doc, update, 'server')
  }
  settle(): void {
    for (const index of this.people.keys()) this.arrive(index)
    for (const index of this.people.keys()) this.show(index)
  }
}

const page = () =>
  new Page(2, [
    { id: 'a', text: 'one two' },
    { id: 'b', text: 'three', children: [{ id: 'c', text: 'nested' }] },
    { id: 'd', text: '' },
  ])

describe('words for a block that is somewhere else', () => {
  it('follow it, key by key, also into the middle and into an empty block', () => {
    const it = page()
    move(it.people[0]!.doc, 'a', 2)
    move(it.people[0]!.doc, 'b', 2)
    move(it.people[0]!.doc, 'd', 0)
    for (const [index, key] of [...'new '].entries()) write(it.people[1]!.doc, 'a', 4 + index, key)
    for (const [index, key] of [...' deep'].entries()) write(it.people[1]!.doc, 'c', 6 + index, key)
    for (const [index, key] of [...'first'].entries()) write(it.people[1]!.doc, 'd', index, key)
    it.arrive(0)
    it.settle()
    expect(blocksOf(it.doc)).toMatchObject([
      { id: 'd', text: 'first' },
      { id: 'a', text: 'one new two' },
      { id: 'b', text: 'three', children: [{ id: 'c', text: 'nested deep' }] },
    ])
    expect(it.strays).toEqual([])
    for (const { doc } of it.people) expect(blocksOf(doc)).toEqual(blocksOf(it.doc))
  })

  it('follow it when it has been moved twice, and when it has another type now', () => {
    const it = page()
    move(it.people[0]!.doc, 'a', 2)
    move(it.people[0]!.doc, 'a', 0, (block) => ({ ...block, type: 'heading' }))
    write(it.people[1]!.doc, 'a', 3, ' x')
    it.arrive(0)
    it.settle()
    expect(textsOf(it.doc)['a']).toBe('one x two')
    expect(it.strays).toEqual([])
  })

  it('keep their corrections and styles', () => {
    const it = page()
    move(it.people[0]!.doc, 'a', 2)
    const typist = it.people[1]!.doc
    write(typist, 'a', 7, ' teh')
    erase(typist, 'a', 9, 2)
    write(typist, 'a', 9, 'he')
    erase(typist, 'a', 0, 4)
    write(typist, 'a', 0, 'bold ', { bold: {} })
    it.arrive(0)
    it.settle()
    const node = (find(it.doc, 'a')!.get(0) as Y.XmlElement).get(0) as Y.XmlText
    expect(node.toDelta()).toEqual([{ insert: 'bold ', attributes: { bold: {} } }, { insert: 'two the' }])
  })

  it('stay when the one who moves or deletes the block has not seen them', () => {
    const it = page()
    move(it.people[0]!.doc, 'a', 2)
    remove(it.people[0]!.doc, 'c')
    write(it.people[1]!.doc, 'a', 3, ' new')
    write(it.people[1]!.doc, 'c', 6, ' gone')
    it.arrive(1)
    it.settle()
    expect(textsOf(it.doc)['a']).toBe('one new two')
    expect(it.words.text).toBe('gone')
  })

  it('are no strays if their author deletes or moves the block himself', () => {
    const it = page()
    const { doc } = it.people[0]!
    write(doc, 'a', 0, 'mine ')
    move(doc, 'a', 2)
    write(doc, 'c', 0, 'mine ')
    remove(doc, 'c')
    const all = Y.mergeUpdates(it.people[0]!.sent.splice(0))
    expect(it.rescue.apply(all, 0).strays.map(({ content }) => content)).not.toContainEqual(expect.any(Y.ContentString))
    expect(textsOf(it.doc)['a']).toBe('mine one two')
  })

  it('do not go into a text that is another one by now', () => {
    const it = page()
    move(it.people[0]!.doc, 'a', 2, (block) => ({ ...block, text: 'one 2' }))
    move(it.people[0]!.doc, 'd', 2, (block) => ({ ...block, text: 'full' }))
    write(it.people[1]!.doc, 'a', 3, '!')
    write(it.people[1]!.doc, 'a', 8, ' end')
    write(it.people[1]!.doc, 'd', 0, 'start')
    // Only what is before it is still the same.
    write(it.people[1]!.doc, 'a', 5, 'middle ')
    it.arrive(0)
    it.settle()
    expect(textsOf(it.doc)).toMatchObject({ a: 'one! 2', d: 'full' })
    expect(it.words.text.split('\n').toSorted()).toEqual(['end', 'middle', 'start'])
  })

  it('come together from several updates, with a line for each place', () => {
    const it = page()
    remove(it.people[0]!.doc, 'a')
    remove(it.people[0]!.doc, 'c')
    for (const [index, key] of [...' IMPORTANT'].entries()) {
      write(it.people[1]!.doc, 'a', 7 + index, key)
      write(it.people[1]!.doc, 'c', index, key)
    }
    it.arrive(0)
    it.settle()
    expect(it.words.text).toBe('IMPORTANT\nIMPORTANT')
  })

  it('go on with what the same person wrote before, not with the words of another one', () => {
    const it = new Page(3, [
      { id: 'a', text: 'one' },
      { id: 'b', text: 'two' },
    ])
    const [first, second, third] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc, Y.Doc]
    write(first, 'a', 3, ' mine')
    it.arrive(0)
    it.show(1)
    write(first, 'a', 8, ' too')
    write(second, 'a', 8, ' yours')
    remove(third, 'a')
    it.arrive(2)
    const words = new LostWords()
    words.add(it.strays.splice(0))
    const goesOn = [0, 1].map((index) => {
      it.arrive(index)
      const strays = it.strays.splice(0)
      expect(strays).toHaveLength(1)
      return words.isContinuedBy(strays)
    })
    expect(goesOn).toEqual([true, false])
  })

  it('are in the one copy that is left when two people move the block', () => {
    for (const first of [0, 1]) {
      const it = page()
      move(it.people[0]!.doc, 'b', 0)
      write(it.people[1]!.doc, 'b', 5, '!')
      move(it.people[1]!.doc, 'b', 2)
      write(it.people[0]!.doc, 'b', 0, 'x ')
      write(it.people[1]!.doc, 'b', 0, 'y ')
      write(it.people[1]!.doc, 'c', 0, 'z ')
      it.arrive(first)
      it.settle()
      expect(containers(it.doc)).toHaveLength(4)
      expect(toBlock(find(it.doc, 'b')!)).toMatchObject({
        text: expect.stringMatching(/^(x y|y x) three!$/),
        children: [{ id: 'c', text: 'z nested' }],
      })
      expect(it.strays).toEqual([])
      for (const { doc } of it.people) expect(blocksOf(doc)).toEqual(blocksOf(it.doc))
    }
  })

  it('are never gone because their letters happen to be in a longer word of the other copy', () => {
    for (const first of [0, 1]) {
      const it = page()
      write(it.people[0]!.doc, 'b', 5, ' an')
      write(it.people[1]!.doc, 'b', 5, ' again')
      move(it.people[0]!.doc, 'b', 0)
      move(it.people[1]!.doc, 'b', 2)
      it.arrive(first)
      it.settle()
      const text = it.doc.getXmlFragment('document').toString()
      expect(text).toMatch(/ an\b/)
      expect(text).toMatch(/ again\b/)
      for (const { doc } of it.people) expect(blocksOf(doc)).toEqual(blocksOf(it.doc))
    }
  })

  it('never give a block two contents if somebody changes its type while it is moved', () => {
    for (const first of [0, 1]) {
      const it = page()
      const [mover, other] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
      move(mover, 'a', 2)
      move(mover, 'b', 2)
      turn(other, 'a', 'heading')
      turn(other, 'b', 'heading')
      write(other, 'b', 5, ' and more')
      it.arrive(first)
      it.settle()
      expect(find(it.doc, 'a')!.toArray()).toHaveLength(1)
      expect(find(it.doc, 'b')!.toArray()).toHaveLength(2)
      expect(textsOf(it.doc)).toMatchObject({ a: 'one two', b: 'three and more' })
      // All of it is on the page: nobody has to hear about it.
      expect(it.words.text).toBe('')
      for (const { doc } of it.people) expect(blocksOf(doc)).toEqual(blocksOf(it.doc))
    }
  })

  describe('go along with the text when somebody joins the line with the one before', () => {
    /** Person 0 joins b with a, from a letter of b on; what was below b is below a then. */
    const join = (doc: Y.Doc, from = 0) =>
      doc.transact(() => {
        const { text } = toBlock(find(doc, 'b')!)
        remove(doc, 'b')
        write(doc, 'a', 100, text.slice(from))
      })

    it('whether they come before or after', () => {
      for (const order of [
        [0, 1],
        [1, 0],
      ]) {
        const it = page()
        const [joiner, typist] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
        join(joiner)
        for (const [at, letter] of [...' more'].entries()) write(typist, 'b', 5 + at, letter)
        write(typist, 'b', 0, 'and ')
        erase(typist, 'b', 13, 1)
        for (const index of order) it.arrive(index)
        it.settle()
        expect(textsOf(it.doc)['a']).toBe('one twoand three mor')
        expect(it.strays).toEqual([])
        for (const { doc } of it.people) expect(blocksOf(doc)).toEqual(blocksOf(it.doc))
      }
    })

    it('also if a part of the line was deleted with it', () => {
      const it = page()
      const [joiner, typist] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
      join(joiner, 2)
      write(typist, 'b', 5, ' more')
      it.arrive(0)
      it.settle()
      expect(textsOf(it.doc)['a']).toBe('one tworee more')
      expect(it.strays).toEqual([])
    })

    it('also if both lines end with the same letter, which the editor does not write again', () => {
      const it = new Page(2, [
        { id: 'a', text: 'One' },
        { id: 'b', text: 'Two: the' },
      ])
      const [joiner, typist] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
      joiner.transact(() => {
        remove(joiner, 'b')
        write(joiner, 'a', 2, ': th')
      })
      write(typist, 'b', 8, ' words')
      it.arrive(0)
      it.settle()
      expect(textsOf(it.doc)['a']).toBe('On: the words')
    })

    it('but not into a line that only has the same text', () => {
      const it = page()
      const [joiner, typist] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
      joiner.transact(() => {
        remove(joiner, 'b')
        write(joiner, 'a', 100, 'three')
        write(joiner, 'd', 0, 'three')
      })
      write(typist, 'b', 5, ' more')
      it.arrive(0)
      it.settle()
      expect(textsOf(it.doc)).toEqual({ a: 'one twothree', d: 'three' })
      // Nobody knows which one it was, so the author is told.
      expect(it.words.text).toBe('more')
    })
  })

  it('find their block after two people changed its type and one of them moves it on', () => {
    for (const [first, second] of [
      [5, 6],
      [6, 5],
    ] as const) {
      const it = page()
      const [one, other] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
      one.clientID = first
      other.clientID = second
      // The line of the first one has words of its own, so it stays. The other one also removes what is below it.
      turn(one, 'b', 'heading')
      write(one, 'b', 5, ' mine')
      other.transact(() => {
        find(other, 'b')!.delete(1)
        turn(other, 'b', 'quote')
      })
      it.arrive(0)
      it.arrive(1)
      expect(toBlock(find(it.doc, 'b')!)).toMatchObject({ type: 'heading', text: 'three mine', children: [] })
      move(one, 'b', 0)
      write(one, 'b', 10, ' again')
      it.arrive(0)
      write(other, 'b', 5, ' too')
      it.settle()
      expect(textsOf(it.doc)['b']).toMatch(/^three( too)? mine again( too)?$/)
      expect(textsOf(it.doc)['b']).toContain(' too')
      expect(it.strays).toEqual([])
      for (const { doc } of it.people) expect(blocksOf(doc)).toEqual(blocksOf(it.doc))
    }
  })

  describe('a new block inside a block that somebody else moves is written again by the server', () => {
    /** Person 1 writes x into a, which person 0 moves. x is there for all but its author, who has not heard of it. */
    const written = () => {
      const it = page()
      const [mover, author] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
      find(author, 'a')!.insert(1, [element('blockGroup', {}, [toElement({ id: 'x', text: 'new' })])])
      move(mover, 'a', 2)
      it.arrive(0)
      it.arrive(1)
      it.show(0)
      expect(textsOf(it.doc)).not.toHaveProperty('x')
      expect(toBlock(find(it.doc, 'a')!).children).toMatchObject([{ id: 'x', text: 'new' }])
      return { it, mover, author }
    }
    const isThere = (doc: Y.Doc) => containers(doc).filter((one) => one.getAttribute('id') === 'x').length

    it('goes if its author deletes it', () => {
      const { it, author } = written()
      ;(find(author, 'a')!.get(1) as Y.XmlElement).delete(0)
      it.settle()
      expect(isThere(it.doc)).toBe(0)
      expect(it.words.text).toBe('')
    })

    it('stays if its author deletes or moves it without having seen what somebody else wrote into it', () => {
      for (const isMoved of [false, true]) {
        const { it, mover, author } = written()
        write(mover, 'x', 3, ' words of somebody else')
        it.arrive(0)
        if (isMoved) groupOf(author).insert(0, [toElement(toBlock(find(author, 'x')!))])
        const group = find(author, 'a')!.get(1) as Y.XmlElement
        group.delete(0)
        it.settle()
        expect(isThere(it.doc), `moved: ${isMoved}`).toBe(1)
        expect(toBlock(find(it.doc, 'x')!).text).toBe('new words of somebody else')
        for (const { doc } of it.people) expect(blocksOf(doc)).toEqual(blocksOf(it.doc))
      }
    })
  })

  it('come with new blocks below a block that is somewhere else', () => {
    const it = page()
    const typist = it.people[1]!.doc
    move(it.people[0]!.doc, 'b', 0)
    move(it.people[0]!.doc, 'a', 1)
    const nested = find(typist, 'b')!.get(1) as Y.XmlElement
    nested.insert(1, [toElement({ id: 'x', text: 'second' })])
    find(typist, 'a')!.insert(1, [element('blockGroup', {}, [toElement({ id: 'y', text: 'below' })])])
    it.arrive(0)
    it.settle()
    expect(toBlock(find(it.doc, 'b')!).children).toMatchObject([{ id: 'c' }, { id: 'x', text: 'second' }])
    expect(toBlock(find(it.doc, 'a')!).children).toMatchObject([{ id: 'y', text: 'below' }])
    expect(it.strays).toEqual([])
  })

  it('are there once if somebody moves two blocks while another person puts one below the other', () => {
    for (const first of [0, 1])
      for (const isOneStep of [true, false]) {
        const it = page()
        const [mover, other] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
        const moveBoth = () => {
          move(mover, 'a', 1)
          move(mover, 'd', 0)
        }
        if (isOneStep) mover.transact(moveBoth)
        else moveBoth()
        write(mover, 'd', 0, 'moved')
        other.transact(() => {
          remove(other, 'd')
          find(other, 'a')!.insert(1, [element('blockGroup', {}, [toElement({ id: 'd', text: '' })])])
        })
        it.arrive(first)
        it.settle()
        const all = containers(it.doc)
        expect(all.map((one) => one.getAttribute('id')).toSorted()).toEqual(['a', 'b', 'c', 'd'])
        expect(toBlock(find(it.doc, 'd')!).text).toBe('moved')
        // An editor cannot show a block with an empty group.
        for (const one of all) expect((one.get(1) as Y.XmlElement | undefined)?.length).not.toBe(0)
        for (const { doc } of it.people) expect(blocksOf(doc)).toEqual(blocksOf(it.doc))
      }
  })

  it('are there once if a new block went along with another one and its author moves it on', () => {
    const it = page()
    const [mover, author] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
    move(mover, 'b', 0)
    const nested = find(author, 'b')!.get(1) as Y.XmlElement
    nested.insert(1, [toElement({ id: 'x', text: 'new' })])
    it.arrive(1)
    write(author, 'x', 3, ' words')
    move(author, 'x', 2)
    it.arrive(0)
    it.settle()
    const all = containers(it.doc)
    expect(all.map((one) => one.getAttribute('id')).toSorted()).toEqual(['a', 'b', 'c', 'd', 'x'])
    expect(toBlock(find(it.doc, 'x')!).text).toBe('new words')
    expect(it.strays).toEqual([])
    for (const { doc } of it.people) expect(blocksOf(doc)).toEqual(blocksOf(it.doc))
  })

  it('stay when somebody undoes a move after they were typed', () => {
    const it = page()
    const [mover, typist] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
    write(mover, 'b', 5, ' mine')
    move(mover, 'b', 0)
    it.settle()
    write(typist, 'b', 10, ' end')
    write(typist, 'b', 0, 'start ')
    write(typist, 'c', 3, '!')
    it.arrive(1)
    it.show(0)
    it.people[0]!.undo.undo()
    it.settle()
    expect(blocksOf(it.doc)).toMatchObject([
      { id: 'a' },
      { id: 'b', text: 'start three mine end', children: [{ id: 'c', text: 'nes!ted' }] },
      { id: 'd' },
    ])
    expect(it.strays).toEqual([])
    // Undoing what one typed oneself is meant.
    it.people[0]!.undo.undo()
    it.settle()
    expect(textsOf(it.doc)['b']).toBe('start three end')
    for (const { doc } of it.people) expect(blocksOf(doc)).toEqual(blocksOf(it.doc))
  })

  it('are found again after a reconnect that sends everything once more', () => {
    const it = page()
    const typist = it.people[1]!
    move(it.people[0]!.doc, 'a', 2)
    it.arrive(0)
    write(typist.doc, 'a', 0, 'late ')
    const before = Y.encodeStateVector(it.doc)
    it.arrive(1)
    it.show(1)
    // The answer to a state that the server had before it got the words.
    expect(it.rescue.apply(Y.encodeStateAsUpdate(typist.doc, before), 1).strays).toEqual([])
    expect(it.rescue.apply(Y.encodeStateAsUpdate(typist.doc), 1).strays).toEqual([])
    it.settle()
    expect(textsOf(it.doc)['a']).toBe('late one two')
  })
})

describe('people with slow connections (random)', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f']
  const start = (): Block[] => [
    { id: 'a', text: 'alpha alpha' },
    { id: 'b', text: 'beta', children: [{ id: 'c', text: 'gamma gamma' }] },
    { id: 'd', text: '' },
    { id: 'e', type: 'heading', text: 'epsilon' },
    { id: 'f', text: 'zeta' },
  ]
  const step = fc.record({
    who: fc.nat(2),
    kind: fc.constantFrom('type', 'type', 'type', 'erase', 'move', 'style', 'turn', 'delete', 'undo', 'arrive', 'show'),
    block: fc.nat(ids.length - 1),
    at: fc.nat(12),
  })

  it('no word disappears, and all copies are equal in the end', () => {
    let onPage = 0
    let lost = 0
    let twice = 0
    let moved = 0
    fc.assert(
      fc.property(fc.array(step, { minLength: 10, maxLength: 80 }), (steps) => {
        const it = new Page(3, start())
        // Each word is one sign, so that nobody can write into the middle of it.
        const typed: string[] = []
        const own = it.people.map(() => new Set<string>())
        const meant = new Set<string>()
        const turned = new Set<string>()
        for (const { who, kind, block, at } of steps) {
          const { doc, undo } = it.people[who]!
          const id = ids[block]!
          const container = find(doc, id)
          if (kind === 'arrive') it.arrive(who, 1 + (at % 4))
          else if (kind === 'show') it.show(who, 1 + (at % 4))
          // Two people who put the first block below another one at the same time make two groups, see `turn`.
          else if (kind === 'undo' && who > 0) continue
          else if (kind === 'undo') {
            const before = JSON.stringify(blocksOf(doc))
            undo.undo()
            undo.clear()
            const after = JSON.stringify(blocksOf(doc))
            for (const word of own[who]!) if (before.includes(word) && !after.includes(word)) meant.add(word)
          } else if (!container) continue
          else if (kind === 'type') {
            typed.push(String.fromCharCode(0x4e00 + typed.length))
            own[who]!.add(typed.at(-1)!)
            write(doc, id, at, typed.at(-1)!)
          } else if (kind === 'erase') {
            for (const sign of toBlock(container).text.slice(at, at + 3)) meant.add(sign)
            erase(doc, id, at, 3)
          } else if (kind === 'move') move(doc, id, at % 5)
          else if (kind === 'style') move(doc, id, at % 5, (one) => ({ ...one, type: at % 2 ? 'heading' : 'callout' }))
          // Two changes of the type of one block at the same time make two contents, also without this code.
          else if (kind === 'turn') {
            if (block % 3 === who && !turned.has(id)) turn(doc, id, at % 2 ? 'heading' : 'callout')
            turned.add(id)
          } else if (groupOf(doc).length > 2) {
            for (const sign of JSON.stringify(toBlock(container))) meant.add(sign)
            remove(doc, id)
          }
        }
        it.settle()
        const text = JSON.stringify(blocksOf(it.doc))
        for (const word of typed) {
          if (text.includes(word)) onPage++
          else if (!meant.has(word)) {
            lost++
            expect(it.words.text).toContain(word)
          }
        }
        for (const { doc } of it.people) expect(blocksOf(doc)).toEqual(blocksOf(it.doc))
        const all = containers(it.doc).map((one) => one.getAttribute('id'))
        twice += all.length - new Set(all).size
        moved += steps.filter(({ kind }) => kind === 'move' || kind === 'style').length
        // An editor can only show a block with one content and perhaps a group that is not empty.
        for (const one of containers(it.doc)) {
          const [content, group, ...more] = one.toArray() as Y.XmlElement[]
          expect([
            content!.nodeName === 'blockGroup',
            group?.nodeName ?? 'blockGroup',
            group?.length === 0,
            more,
          ]).toEqual([false, 'blockGroup', false, []])
        }
      }),
      { numRuns: Number(process.env['FC_RUNS'] ?? 300), seed, endOnFailure: true },
    )
    process.stderr.write(`${JSON.stringify({ onPage, lost, twice, moved })}\n`)
    expect(onPage).toBeGreaterThan(0)
    expect(lost).toBeGreaterThan(0)
  }, 120_000)
})

describe('two change the type of one line at the same moment, and one has a word that begins one of the other', () => {
  const lines = (it: Page) => blocksOf(it.doc).map(({ text }) => text)
  /** What a browser sends that was away for a moment: everything at once. */
  const atOnce = ({ people }: Page) => {
    for (const person of people) person.sent.splice(0, person.sent.length, Y.mergeUpdates(person.sent))
  }

  it.each([
    ['before', 0],
    ['before', 1],
    ['after', 0],
    ['after', 1],
  ] as const)('a word of their own stays, typed %s the change (%i first)', (when, first) => {
    for (const isAtOnce of [false, true]) {
      const it = new Page(2, [{ id: 'a', text: 'Run tests' }])
      const [ada, ben] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
      for (const [doc, type, word] of [
        [ada, 'heading', 'all '],
        [ben, 'quote', 'a '],
      ] as const) {
        if (when === 'after') turn(doc, 'a', type)
        write(doc, 'a', 4, word)
        if (when === 'before') turn(doc, 'a', type)
      }
      if (isAtOnce) atOnce(it)
      it.arrive(first)
      it.settle()
      const words = lines(it).flatMap((line) => line.split(' '))
      expect(words).toContain('all')
      expect(words).toContain('a')
    }
  })

  // Browsers send a change that writes a block again in a message of its own (`connection.ts` in the web app).
  it.each([
    ['both change the type', (doc: Y.Doc) => turn(doc, 'a', 'heading')],
    ['one moves it', (doc: Y.Doc) => move(doc, 'a', 1)],
  ])('the line is there once, with what each of them typed right before or after it: %s', (_, change) => {
    for (const first of [0, 1])
      for (const when of ['before', 'between', 'after']) {
        const it = new Page(2, [
          { id: 'z', text: 'zero' },
          { id: 'a', text: 'note [b note [a' },
        ])
        const [ada, ben] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
        if (when !== 'before') change(ada)
        if (when === 'after') turn(ben, 'a', 'quote')
        write(ada, 'a', 15, ']')
        write(ben, 'a', 7, ']')
        if (when === 'before') change(ada)
        if (when !== 'after') turn(ben, 'a', 'quote')
        it.arrive(first)
        it.settle()
        expect(lines(it).toSorted()).toEqual(['note [b] note [a]', 'zero'])
        for (const { doc } of it.people) expect(blocksOf(doc)).toEqual(blocksOf(it.doc))
      }
  })

  it.each([0, 1])('the line is there once if the word was only copied while somebody typed it (%i first)', (first) => {
    for (const isAtOnce of [false, true]) {
      const it = new Page(2, [{ id: 'a', text: 'Run tests' }])
      const [ada, ben] = it.people.map(({ doc }) => doc) as [Y.Doc, Y.Doc]
      for (const [at, key] of [...' hel'].entries()) write(ada, 'a', 3 + at, key)
      it.settle()
      turn(ben, 'a', 'quote')
      for (const [at, key] of [...'lo'].entries()) write(ada, 'a', 7 + at, key)
      turn(ada, 'a', 'heading')
      if (isAtOnce) atOnce(it)
      it.arrive(first)
      it.settle()
      expect(lines(it)).toEqual(['Run hello tests'])
    }
  })
})
