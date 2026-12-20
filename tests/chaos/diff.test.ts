import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  appendUpdate,
  applyOperations,
  blocksToState,
  checksum,
  extractBlocks,
  markCommentUpdate,
  restoreUpdate,
  stateToBlocks,
  unmarkCommentUpdate,
} from '../../apps/server/src/docs/ydoc.ts'
import { containers, generator, plainText, textOfBlock } from './support.ts'

/**
 * Server-side block changes are computed on a copy of the page and written back as a diff. People keep typing in the
 * meantime, so the diff must leave blocks it did not change alone: found by the model test (seeds 13, 16 and 18),
 * where an agent moved or deleted a block and a mark a person had deleted at the same moment was back.
 */

const markdownToBlocks = () => []
const fragment = (doc: Y.Doc) => doc.getXmlFragment('document')
const textOf = (doc: Y.Doc, id: string) => plainText(containers(fragment(doc)).get(id)!)
const typeInto = (doc: Y.Doc, id: string, text: string) => {
  const node = textOfBlock(containers(fragment(doc)).get(id)!)!
  node.insert(node.length, text)
}
const deleteFrom = (doc: Y.Doc, id: string, text: string) => {
  const node = textOfBlock(containers(fragment(doc)).get(id)!)!
  const at = (node.toDelta() as { insert: unknown }[])
    .map((d) => (typeof d.insert === 'string' ? d.insert : '\0'))
    .join('')
    .indexOf(text)
  if (at === -1) throw new Error(`${text} is not in ${id}`)
  node.delete(at, text.length)
}
const replicas = (blocks: { id: string; content: string }[]) => {
  const server = new Y.Doc()
  Y.applyUpdate(server, blocksToState(blocks.map((b) => ({ ...b, type: 'paragraph' })) as never))
  const client = new Y.Doc()
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server))
  const sync = () => {
    Y.applyUpdate(server, Y.encodeStateAsUpdate(client, Y.encodeStateVector(server)))
    Y.applyUpdate(client, Y.encodeStateAsUpdate(server, Y.encodeStateVector(client)))
  }
  return { server, client, sync }
}

describe('chaos: server diffs and concurrent typing', () => {
  it('moving a block leaves the text of the blocks it passes untouched', () => {
    const { server, client, sync } = replicas([
      { id: 'b0', content: 'zero' },
      { id: 'ag1', content: 'agent one' },
      { id: 'b1', content: 'one' },
      { id: 'ag2', content: 'agent two' },
      { id: 'b2', content: 'two' },
    ])
    for (const id of ['b0', 'b1', 'b2']) typeInto(client, id, ` typed-${id}`)
    sync()
    const { update } = applyOperations(Y.encodeStateAsUpdate(server), {
      operations: [{ op: 'move', blockId: 'ag1', after: 'b2' }],
      markdownToBlocks,
    })
    // Meanwhile the person deletes in one passed block and types in another.
    deleteFrom(client, 'b1', ' typed-b1')
    typeInto(client, 'b2', ' more')
    Y.applyUpdate(server, update!)
    sync()
    expect(textOf(server, 'b1')).toBe('one')
    expect(textOf(server, 'b2')).toBe('two typed-b2 more')
    expect(textOf(server, 'ag1')).toBe('agent one')
    expect([...containers(fragment(server)).keys()]).toEqual(['b0', 'b1', 'ag2', 'b2', 'ag1'])
    expect(fragment(client).toJSON()).toBe(fragment(server).toJSON())
  })

  it('keeps every concurrent edit in its own block whatever the server changes (random, 6 seeds)', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const rng = generator(seed)
      const { server, client, sync } = replicas([0, 1, 2, 3, 4].map((n) => ({ id: `b${n}`, content: `seed ${n}` })))
      // Mark -> block it was typed into; deleted marks.
      const typed = new Map<string, string>()
      const deleted = new Set<string>()
      const threads: string[] = []
      let marks = 0
      let agents = 0
      for (let step = 0; step < 250; step++) {
        const ids = [...containers(fragment(client)).keys()]
        const people = ids.filter((id) => id.startsWith('b'))
        for (let k = 0; k < 2; k++) {
          const id = rng.pick(people)
          const mark = `C${marks++}Z`
          typeInto(client, id, ` ${mark}`)
          typed.set(mark, id)
        }
        sync()
        const state = Y.encodeStateAsUpdate(server)
        const blocks = stateToBlocks(state)
        const own = blocks.filter((block) => block.id.startsWith('ag'))
        const roll = rng.next()
        let update: Uint8Array | null = null
        const operation =
          roll < 0.25 || own.length === 0
            ? 'insert'
            : roll < 0.4
              ? 'delete'
              : roll < 0.55
                ? 'move'
                : roll < 0.65
                  ? 'replace_text'
                  : roll < 0.75
                    ? 'extract'
                    : roll < 0.82
                      ? 'append'
                      : roll < 0.9
                        ? 'comment'
                        : 'uncomment'
        if (roll < 0.25 || own.length === 0) {
          const after = rng.chance(0.1) ? null : rng.pick(blocks).id
          const id = `ag${agents++}`
          update = applyOperations(state, {
            operations: [{ op: 'insert', after, blocks: [{ id, type: 'paragraph', content: `agent ${id} text` }] }],
            markdownToBlocks,
          }).update
        } else if (roll < 0.4) {
          const block = rng.pick(own)
          update = applyOperations(state, {
            operations: [{ op: 'delete', blockId: block.id, checksum: checksum(block) }],
            markdownToBlocks,
          }).update
        } else if (roll < 0.55) {
          const block = rng.pick(own)
          const after = rng.chance(0.1) ? null : rng.pick(blocks.filter((b) => b.id !== block.id)).id
          update = applyOperations(state, {
            operations: [{ op: 'move', blockId: block.id, after }],
            markdownToBlocks,
          }).update
        } else if (roll < 0.65) {
          update = applyOperations(state, {
            operations: [{ op: 'replace_text', blockId: rng.pick(own).id, find: 'text', replace: 'text more' }],
            markdownToBlocks,
          }).update
        } else if (roll < 0.75) {
          update = extractBlocks(state, [rng.pick(own).id]).update
        } else if (roll < 0.82) {
          const id = `ag${agents++}`
          update = appendUpdate(state, [
            {
              id,
              type: 'paragraph',
              props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' },
              content: [{ type: 'text', text: `moved ${id} text`, styles: {} }],
              children: [],
            },
          ] as never)
        } else if (roll < 0.9) {
          const thread = `t${step}`
          const marked = markCommentUpdate(state, thread, rng.pick(own).id, { text: 'text', occurrence: 0 })
          if (marked) {
            update = marked.update
            threads.push(thread)
          }
        } else if (threads.length > 0) {
          update = unmarkCommentUpdate(state, threads.splice(rng.int(0, threads.length - 1), 1)[0]!)
        }
        // The person deletes one of their marks and types a new one while the server change is on its way.
        const alive = [...typed.keys()].filter((mark) => !deleted.has(mark))
        const victim = rng.pick(alive)
        deleteFrom(client, typed.get(victim)!, ` ${victim}`)
        deleted.add(victim)
        const id = rng.pick(people)
        const mark = `C${marks++}Z`
        typeInto(client, id, ` ${mark}`)
        typed.set(mark, id)
        if (update) Y.applyUpdate(server, update)
        sync()
        const now = plainText(fragment(server))
        const back = [...deleted].filter((gone) => now.includes(` ${gone}`))
        expect({ seed, step, operation, back }).toEqual({ seed, step, operation, back: [] })
      }
      expect(fragment(client).toJSON()).toBe(fragment(server).toJSON())
      for (const [mark, id] of typed) {
        const where = [...containers(fragment(server)).entries()]
          .filter(([, container]) => plainText(container).includes(` ${mark}`))
          .map(([blockId]) => blockId)
        expect({ seed, mark, where }).toEqual({ seed, mark, where: deleted.has(mark) ? [] : [id] })
      }
    }
  })

  it('a restore keeps edits made offline in blocks it keeps, wherever the blocks moved', () => {
    const { server, client, sync } = replicas([
      { id: 'b0', content: 'zero' },
      { id: 'b1', content: 'one' },
      { id: 'b2', content: 'two' },
    ])
    const version = Y.encodeStateAsUpdate(server)
    // After the version: an agent moves b0 to the end.
    Y.applyUpdate(
      server,
      applyOperations(Y.encodeStateAsUpdate(server), {
        operations: [{ op: 'move', blockId: 'b0', after: 'b2' }],
        markdownToBlocks,
      }).update!,
    )
    sync()
    // A person types offline into every block while the version is restored.
    for (const id of ['b0', 'b1', 'b2']) typeInto(client, id, ` offline-${id}`)
    Y.applyUpdate(server, restoreUpdate(Y.encodeStateAsUpdate(server), version)!)
    sync()
    expect([...containers(fragment(server)).keys()]).toEqual(['b0', 'b1', 'b2'])
    // b0 went back to its old place: a moved block is new there, so its offline text is lost (documented).
    expect(textOf(server, 'b1')).toBe('one offline-b1')
    expect(textOf(server, 'b2')).toBe('two offline-b2')
  })
})
