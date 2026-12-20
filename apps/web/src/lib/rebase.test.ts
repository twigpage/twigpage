import { describe, expect, it } from 'vitest'
import { changedFields, changeFrom, lostEntries, rebaseFields, rebaseList } from './rebase.ts'

describe('changes on top of what others have saved', () => {
  it('keeps what others added, and what they removed stays away', () => {
    expect(rebaseList(['a', 'b', 'c'], ['a', 'b', 'c', 'mine'], ['a', 'c', 'theirs'])).toEqual([
      'a',
      'c',
      'theirs',
      'mine',
    ])
    expect(rebaseList(['a', 'b'], ['a'], ['a', 'b', 'c'])).toEqual(['a', 'c'])
    expect(rebaseList(['a', 'b'], ['a', 'b', 'c'], ['a', 'b', 'c'])).toEqual(['a', 'b', 'c'])
  })

  it('knows entries by their id, and does not bring back one that was changed here and removed there', () => {
    const [one, two] = [
      { id: '1', name: 'One' },
      { id: '2', name: 'Two' },
    ]
    const renamed = { ...one, name: 'Uno' }
    expect(rebaseList([one, two], [renamed, two], [one, { ...two, name: 'Dos' }])).toEqual([
      renamed,
      { ...two, name: 'Dos' },
    ])
    expect(rebaseList([one, two], [renamed, two], [two])).toEqual([two])
  })

  it('keeps a new order, with the entries of others behind their neighbours', () => {
    expect(rebaseList(['a', 'b', 'c'], ['c', 'a', 'b'], ['a', 'x', 'b', 'c'])).toEqual(['c', 'a', 'x', 'b'])
    expect(rebaseList(['a', 'b', 'c'], ['c', 'a', 'b'], ['x', 'y', 'a', 'b', 'c'])).toEqual(['x', 'y', 'c', 'a', 'b'])
  })

  it('merges objects field by field', () => {
    const before = { name: 'Hook', events: ['a'], enabled: true }
    const mine = { name: 'Hook', events: ['a', 'b'], enabled: false }
    expect(rebaseFields(before, mine, { name: 'Renamed', events: ['a', 'c'], enabled: true })).toEqual({
      name: 'Renamed',
      events: ['a', 'c', 'b'],
      enabled: false,
    })
  })

  it('merges objects inside objects as well, unless they are of different kinds', () => {
    const server = { kind: 'sftp', host: 'old.example.com', port: 22, path: '/one' }
    const site = (target: object) => ({ name: 'Site', target })
    expect(
      rebaseFields(
        site(server),
        site({ ...server, path: '/two' }),
        site({ ...server, host: 'new.example.com', port: 2222 }),
      ),
    ).toEqual(site({ kind: 'sftp', host: 'new.example.com', port: 2222, path: '/two' }))
    // The path of a folder says nothing about a server.
    const folder = { kind: 'folder', path: 'docs' }
    expect(rebaseFields(site(folder), site({ ...folder, path: 'handbook' }), site(server))).toEqual(
      site({ kind: 'folder', path: 'handbook' }),
    )
    expect(rebaseFields(site(server), site(folder), site({ ...server, port: 2222 }))).toEqual(site(folder))
    expect(rebaseFields(site(folder), site(folder), site(server))).toEqual(site(server))
  })

  it('names the own changes that have no place any more', () => {
    const [one, two, three] = ['One', 'Two', 'Three'].map((name) => ({ id: name, name })) as [Entry, Entry, Entry]
    type Entry = { id: string; name: string }
    const before = [one, two, three]
    const mine = [{ ...one, name: 'Uno' }, two, { ...three, name: 'Tres' }, { id: 'new', name: 'New' }]
    const result = rebaseList(before, mine, [three])
    expect(result.map((entry) => entry.name)).toEqual(['Tres', 'New'])
    // Two is gone as well, but there is no work of this person in it.
    expect(lostEntries(before, mine, result)).toEqual([{ ...one, name: 'Uno' }])
  })

  it('sends only what was changed, and from which value', () => {
    expect(changeFrom({ name: 'A', events: ['a'] }, { name: 'A', events: ['a', 'b'] })).toEqual({
      events: ['a', 'b'],
      before: { events: ['a'] },
    })
    expect(changedFields({ target: { x: 1, y: 2 } }, { target: { y: 2, x: 1 } })).toEqual({})
  })
})
