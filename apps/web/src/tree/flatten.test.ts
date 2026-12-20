import type { TreeNode } from '@twigpage/schema/api'
import { describe, expect, it } from 'vitest'
import { dropTarget, flattenTree, isInside, neededLevels, placeInList } from './flatten.ts'
import { positionInRow } from './TreeDnd.tsx'

const SPACE = 'space'

function node(id: string, parentId: string | null, hasChildren = false): TreeNode {
  return {
    id,
    spaceId: SPACE,
    parentId,
    kind: 'page',
    title: id,
    icon: null,
    hasChildren,
    role: 'full',
    restricted: false,
  }
}

// a (b (c), d), e
const levels = new Map<string | null, TreeNode[]>([
  [null, [node('a', null, true), node('e', null)]],
  ['a', [node('b', 'a', true), node('d', 'a')]],
  ['b', [node('c', 'b')]],
])
const children = (parentId: string | null) => levels.get(parentId)

describe('flattenTree', () => {
  it('lists only the top level when nothing is expanded', () => {
    const rows = flattenTree(children, () => false)
    expect(rows.map((r) => (r.kind === 'node' ? r.node.id : 'loading'))).toEqual(['a', 'e'])
  })

  it('walks expanded levels depth first with depth and position', () => {
    const rows = flattenTree(children, () => true)
    expect(rows.map((r) => (r.kind === 'node' ? `${r.node.id}:${r.depth}:${r.position}/${r.siblings}` : 'x'))).toEqual([
      'a:0:0/2',
      'b:1:0/2',
      'c:2:0/1',
      'd:1:1/2',
      'e:0:1/2',
    ])
  })

  it('shows a loading row for an expanded level that is not loaded yet', () => {
    const partial = (parentId: string | null) => (parentId === 'b' ? undefined : levels.get(parentId))
    const rows = flattenTree(partial, () => true)
    expect(rows[2]).toEqual({ kind: 'loading', parentId: 'b', depth: 2 })
  })

  it('stops at a loop in stale data', () => {
    const loop = (parentId: string | null) => (parentId === null ? [node('x', null, true)] : [node('x', 'x', true)])
    const rows = flattenTree(loop, () => true)
    expect(rows).toHaveLength(2)
  })

  it('handles 5,000 siblings quickly', () => {
    const many = Array.from({ length: 5000 }, (_, i) => node(`n${i}`, null))
    const started = performance.now()
    const rows = flattenTree(
      (p) => (p === null ? many : undefined),
      () => false,
    )
    expect(rows).toHaveLength(5000)
    expect(performance.now() - started).toBeLessThan(200)
  })
})

describe('neededLevels', () => {
  it('names expanded pages whose children are visible', () => {
    expect(neededLevels(children, (id) => id !== 'b')).toEqual(['a'])
    expect(neededLevels(children, () => true)).toEqual(['a', 'b'])
  })
})

describe('dropTarget', () => {
  it('translates a drop position into the move request', () => {
    const over = node('b', 'a')
    expect(dropTarget(over, 'inside')).toEqual({ spaceId: SPACE, parentId: 'b' })
    expect(dropTarget(over, 'before')).toEqual({ spaceId: SPACE, parentId: 'a', before: 'b' })
    expect(dropTarget(over, 'after')).toEqual({ spaceId: SPACE, parentId: 'a', after: 'b' })
  })
})

describe('placeInList', () => {
  const list = ['a', 'b', 'c'].map((id) => node(id, null))
  const ids = (l: TreeNode[]) => l.map((n) => n.id).join('')

  it('places after, before, first and last', () => {
    const x = node('x', null)
    expect(ids(placeInList(list, x, { after: 'a' }))).toBe('axbc')
    expect(ids(placeInList(list, x, { before: 'a' }))).toBe('xabc')
    expect(ids(placeInList(list, x, { after: null }))).toBe('xabc')
    expect(ids(placeInList(list, x, {}))).toBe('abcx')
  })

  it('moves an existing entry instead of duplicating it', () => {
    expect(ids(placeInList(list, list[0]!, { after: 'c' }))).toBe('bca')
  })

  it('appends when the anchor is unknown', () => {
    expect(ids(placeInList(list, node('x', null), { before: 'zz' }))).toBe('abcx')
  })
})

describe('isInside', () => {
  const parents: Record<string, string | null> = { a: null, b: 'a', c: 'b', e: null }
  const parentOf = (id: string) => parents[id]

  it('detects the page itself and its descendants', () => {
    expect(isInside('a', 'a', parentOf)).toBe(true)
    expect(isInside('a', 'c', parentOf)).toBe(true)
    expect(isInside('b', 'e', parentOf)).toBe(false)
    expect(isInside('a', null, parentOf)).toBe(false)
  })

  it('terminates on a loop', () => {
    expect(isInside('z', 'p', (id) => (id === 'p' ? 'q' : 'p'))).toBe(false)
  })
})

describe('positionInRow', () => {
  it('splits a row into before, inside and after', () => {
    expect(positionInRow(102, 100, 30, true)).toBe('before')
    expect(positionInRow(115, 100, 30, true)).toBe('inside')
    expect(positionInRow(128, 100, 30, true)).toBe('after')
  })

  it('only offers before and after when nesting is not possible', () => {
    expect(positionInRow(112, 100, 30, false)).toBe('before')
    expect(positionInRow(118, 100, 30, false)).toBe('after')
  })
})
