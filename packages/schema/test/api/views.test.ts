import { describe, expect, it } from 'vitest'
import { changeColumns, changeGroups, ViewConfig } from '../../src/api/index.ts'

describe('changes of single columns', () => {
  const { columns } = ViewConfig.parse({
    columns: [{ field: 'title' }, { field: 'aaaa', width: 200 }, { field: 'bbbb', wrap: true }],
  })
  const fields = (changes: Parameters<typeof changeColumns>[1], list = columns) =>
    changeColumns(list, changes).map((column) => column.field)

  it('keeps every setting that is not named', () => {
    const result = changeColumns(columns, [
      { field: 'aaaa', aggregate: 'sum' },
      { field: 'bbbb', width: 90 },
    ])
    expect(result).toEqual([
      { field: 'title', width: null, wrap: false, aggregate: null },
      { field: 'aaaa', width: 200, wrap: false, aggregate: 'sum' },
      { field: 'bbbb', width: 90, wrap: true, aggregate: null },
    ])
    expect(changeColumns(result, [{ field: 'aaaa', width: null }])[1]).toMatchObject({ width: null, aggregate: 'sum' })
    expect(columns[1]).toMatchObject({ width: 200, aggregate: null })
  })

  it('moves, shows and hides columns', () => {
    expect(fields([{ field: 'bbbb', after: 'title' }])).toEqual(['title', 'bbbb', 'aaaa'])
    expect(fields([{ field: 'bbbb', after: null }])).toEqual(['bbbb', 'title', 'aaaa'])
    expect(fields([{ field: 'cccc', shown: true }])).toEqual(['title', 'aaaa', 'bbbb', 'cccc'])
    expect(fields([{ field: 'cccc', shown: true, after: 'aaaa' }])).toEqual(['title', 'aaaa', 'cccc', 'bbbb'])
    expect(fields([{ field: 'aaaa', shown: false }])).toEqual(['title', 'bbbb'])
    // Shown already: nothing moves.
    expect(fields([{ field: 'aaaa', shown: true }])).toEqual(['title', 'aaaa', 'bbbb'])
  })

  it('makes sense of changes that others have overtaken', () => {
    expect(fields([{ field: 'cccc', width: 100 }])).toEqual(['title', 'aaaa', 'bbbb'])
    expect(fields([{ field: 'cccc', shown: false }])).toEqual(['title', 'aaaa', 'bbbb'])
    expect(fields([{ field: 'aaaa', after: 'cccc' }])).toEqual(['title', 'bbbb', 'aaaa'])
  })

  it('treats the title as shown when it is not listed', () => {
    const rest = columns.slice(1)
    expect(changeColumns(rest, [{ field: 'title', width: 250 }])[0]).toMatchObject({ field: 'title', width: 250 })
    expect(fields([{ field: 'bbbb', after: 'title' }], rest)).toEqual(['bbbb', 'aaaa'])
  })
})

it('hides and shows single groups', () => {
  const changes = [
    { key: 'b', hidden: true },
    { key: 'a', hidden: false },
    { key: 'c', hidden: true },
  ]
  expect(changeGroups(['a', 'b'], changes)).toEqual(['b', 'c'])
})
