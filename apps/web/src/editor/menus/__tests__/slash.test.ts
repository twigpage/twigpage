import { describe, expect, it } from 'vitest'
import { filterItems, groupItems, searchForms, withBothLanguages } from '../slash/items.tsx'

const item = (key: string, title: string, group = 'Basic', aliases: string[] = []) => ({
  key,
  title,
  group,
  aliases,
  onItemClick: () => undefined,
})

describe('slash menu items', () => {
  const items = withBothLanguages([
    item('heading', 'Heading 1', 'Headings'),
    item('bullet_list', 'Bullet List'),
    item('check_list', 'Check List'),
    item('quote', 'Quote'),
    item('table', 'Table', 'Advanced'),
  ])

  it('finds items by the German title in the English interface', () => {
    expect(filterItems(items, 'überschrift').map((i) => i.key)).toContain('heading')
    expect(filterItems(items, 'zitat').map((i) => i.key)).toEqual(['quote'])
  })

  it('finds items by English words in the German interface', () => {
    const german = withBothLanguages([item('check_list', 'Checkliste'), item('table', 'Tabelle')])
    expect(filterItems(german, 'todo').map((i) => i.key)).toEqual(['check_list'])
    expect(filterItems(german, 'table').map((i) => i.key)).toEqual(['table'])
  })

  it('accepts umlauts written out', () => {
    expect(filterItems(items, 'ueberschrift').map((i) => i.key)).toContain('heading')
    expect(searchForms('Größe')).toEqual(['größe', 'groesse', 'grosse'])
  })

  it('puts title matches before alias matches and keeps the order otherwise', () => {
    const list = [
      { title: 'Table', aliases: [] },
      { title: 'Text', aliases: ['plain'] },
      { title: 'Quote', aliases: ['text'] },
    ]
    expect(filterItems(list, 'te').map((i) => i.title)).toEqual(['Text', 'Quote'])
    expect(filterItems(list, 'xt').map((i) => i.title)).toEqual(['Text', 'Quote'])
    expect(filterItems(list, '')).toHaveLength(3)
    expect(filterItems(list, 'nothing')).toEqual([])
  })

  it('keeps items of a group together in the order the groups first appear', () => {
    const grouped = groupItems([
      { title: 'a', group: 'One' },
      { title: 'b', group: 'Two' },
      { title: 'c', group: 'One' },
      { title: 'd' },
    ])
    expect(grouped.map((i) => i.title)).toEqual(['a', 'c', 'b', 'd'])
  })

  it('leaves items without a key as they are', () => {
    const own = { title: 'Callout', aliases: ['hinweis'], onItemClick: () => undefined }
    expect(withBothLanguages([own])[0]).toBe(own)
  })
})
