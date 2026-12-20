import type { Filter, FilterCondition, Property } from '@twigpage/schema/api'
import { describe, expect, it } from 'vitest'
import { parseTsv, pasteTargets, toTsv } from './clipboard.ts'
import { guessType, inferProperties, readCsvFile } from './csv.ts'
import { addDays, diffDays, layoutWeek, monthGrid, shiftValue, spanChange, spanOf, startOfWeek } from './dates.ts'
import {
  asChips,
  changeOperator,
  countConditions,
  defaultCondition,
  fittingFilter,
  fittingSorts,
  fromChips,
  operatorsFor,
  tidy,
  updateAt,
  valueInput,
  valuesForNewRow,
} from './filters.ts'
import { afterEdit, gridKey, rangeOf } from './grid-keys.ts'
import { parseBoolean, parseDate, parseNumber, parseUrl } from './parse.ts'
import { applyChange, changeFromText, formatNumber, textOf } from './values.ts'

const prop = (p: Partial<Property> & Pick<Property, 'type'> & { config?: unknown }): Property =>
  ({ id: 'p1', name: 'P', description: null, internal: false, config: {}, ...p }) as Property

const status = prop({
  id: 'st01',
  type: 'status',
  config: {
    options: [
      { id: 'todo', name: 'To do', color: 'gray', group: 'todo' },
      { id: 'doing', name: 'Doing', color: 'blue', group: 'in_progress' },
      { id: 'done', name: 'Done', color: 'green', group: 'done' },
    ],
    defaultOptionId: null,
  },
})
const tags = prop({
  id: 'tag1',
  type: 'multi_select',
  config: {
    options: [
      { id: 'aaaa', name: 'Red', color: 'red' },
      { id: 'bbbb', name: 'Blue', color: 'blue' },
    ],
  },
})
const lookup = {
  user: (n: string) => (n === 'Ada' ? 'u-ada' : null),
  page: (t: string) => (t === 'Alpha' ? 'p-a' : null),
}

describe('parsing typed values', () => {
  it('reads numbers in German and English notation', () => {
    expect(parseNumber('1,5')).toBe(1.5)
    expect(parseNumber('1.234,56')).toBe(1234.56)
    expect(parseNumber('1,234.56')).toBe(1234.56)
    expect(parseNumber('1.234.567')).toBe(1234567)
    expect(parseNumber('-3 €')).toBe(-3)
    expect(parseNumber('12 %')).toBe(12)
    expect(parseNumber('1.23.4')).toBeNull()
    expect(parseNumber('abc')).toBeNull()
  })

  it('reads dates, date times and ranges', () => {
    expect(parseDate('2030-01-31')?.value).toEqual({ start: '2030-01-31', end: null })
    expect(parseDate('31.01.2030')?.value.start).toBe('2030-01-31')
    expect(parseDate('31 January 2030')?.value.start).toBe('2030-01-31')
    expect(parseDate('2030-01-01 → 2030-01-05')?.value).toEqual({ start: '2030-01-01', end: '2030-01-05' })
    expect(parseDate('2030-01-05 - 2030-01-01')).toBeNull()
    expect(parseDate('31.02.2030')).toBeNull()
    const withTime = parseDate('2030-01-31T10:00:00Z')
    expect(withTime?.hasTime).toBe(true)
    expect(parseDate('31.01.2030 14:30')?.value.start).toMatch(/^2030-01-31T14:30:00[+-]\d{2}:\d{2}$/)
  })

  it('reads booleans and links', () => {
    expect(parseBoolean('Ja')).toBe(true)
    expect(parseBoolean('no')).toBe(false)
    expect(parseBoolean('maybe')).toBeNull()
    expect(parseUrl('example.com/a')).toBe('https://example.com/a')
    expect(parseUrl('javascript:alert(1)')).toBeNull()
  })
})

describe('values', () => {
  it('formats numbers by their setting', () => {
    expect(formatNumber(1234.5, { format: 'plain', decimals: null }, 'en')).toBe('1,234.5')
    expect(formatNumber(1234.5, { format: 'euro', decimals: null }, 'de')).toMatch(/1\.234,50\s€/)
    expect(formatNumber(2048, { format: 'bytes', decimals: null }, 'en')).toBe('2 KB')
    expect(formatNumber(12.345, { format: 'integer', decimals: null }, 'en')).toBe('12')
  })

  it('turns pasted text into changes that fit the type', () => {
    expect(changeFromText('Doing', status, null, lookup)).toEqual({
      kind: 'change',
      change: { set: { st01: 'doing' } },
    })
    expect(changeFromText('Unknown', status, null, lookup)).toEqual({ kind: 'skip' })
    expect(changeFromText('Red, Green', tags, [], lookup)).toEqual({ kind: 'options', names: ['Green'] })
    expect(changeFromText('red; blue', tags, ['aaaa'], lookup)).toEqual({
      kind: 'change',
      change: { add: { tag1: ['bbbb'] }, remove: {} },
    })
    expect(changeFromText('Blue', tags, ['aaaa'], lookup)).toEqual({
      kind: 'change',
      change: { add: { tag1: ['bbbb'] }, remove: { tag1: ['aaaa'] } },
    })
    expect(changeFromText('', tags, ['aaaa'], lookup)).toEqual({
      kind: 'change',
      change: { add: {}, remove: { tag1: ['aaaa'] } },
    })
    expect(changeFromText('x', prop({ type: 'number' }), null, lookup)).toEqual({ kind: 'skip' })
    expect(
      changeFromText('Ada', prop({ type: 'person', config: { single: false, notify: true } }), [], lookup),
    ).toEqual({
      kind: 'change',
      change: { add: { p1: ['u-ada'] }, remove: {} },
    })
    expect(changeFromText(' Line 1\nLine 2 ', null, null, lookup)).toEqual({ kind: 'title', title: 'Line 1 Line 2' })
    expect(changeFromText('2', prop({ type: 'created_time' }), null, lookup)).toEqual({ kind: 'skip' })
  })

  it('applies changes for optimistic display without losing other values', () => {
    const before = { tag1: ['aaaa'], st01: 'todo' }
    expect(applyChange(before, { set: { st01: 'done' }, add: { tag1: ['bbbb', 'aaaa'] }, remove: {} })).toEqual({
      tag1: ['aaaa', 'bbbb'],
      st01: 'done',
    })
    expect(applyChange(before, { remove: { tag1: ['aaaa'] } })).toEqual({ tag1: [], st01: 'todo' })
  })

  it('writes values as text for copying', () => {
    const ctx = { refs: { pages: {}, users: {}, files: {} }, language: 'en' }
    expect(textOf('doing', status, ctx)).toBe('Doing')
    expect(textOf(['aaaa', 'bbbb'], tags, ctx)).toBe('Red, Blue')
    expect(textOf(null, prop({ type: 'checkbox' }), ctx)).toBe('false')
    expect(textOf({ start: '2030-01-02', end: null }, prop({ type: 'date' }), ctx)).toBe('Jan 2, 2030')
  })
})

describe('clipboard', () => {
  it('round-trips cells with tabs, quotes and line breaks', () => {
    const rows = [
      ['a', 'b\tc', 'say "hi"'],
      ['multi\nline', '', 'x'],
    ]
    expect(parseTsv(toTsv(rows))).toEqual(rows)
  })

  it('ignores the trailing line break of spreadsheets and reads a column of lines', () => {
    expect(parseTsv('1\t2\n3\t4\n')).toEqual([
      ['1', '2'],
      ['3', '4'],
    ])
    expect(parseTsv('a\nb\r\nc')).toEqual([['a'], ['b'], ['c']])
  })

  it('fills a selection with a single value and pastes blocks from the corner', () => {
    expect(pasteTargets([['x']], { top: 0, left: 1, bottom: 1, right: 1 }, { rows: 5, columns: 3 })).toEqual([
      { row: 0, column: 1, text: 'x' },
      { row: 1, column: 1, text: 'x' },
    ])
    const block = pasteTargets(
      [
        ['a', 'b'],
        ['c', 'd'],
      ],
      { top: 4, left: 2, bottom: 4, right: 2 },
      { rows: 5, columns: 3 },
    )
    expect(block).toEqual([{ row: 4, column: 2, text: 'a' }])
  })
})

describe('keyboard in the grid', () => {
  const bounds = { rows: 10, cols: 4, pageRows: 5 }
  const at = (row: number, col: number) => ({ focus: { row, col }, anchor: null })

  it('moves with arrows and stops at the edges', () => {
    expect(gridKey(at(0, 0), { key: 'ArrowDown' }, bounds)?.state.focus).toEqual({ row: 1, col: 0 })
    expect(gridKey(at(0, 0), { key: 'ArrowUp' }, bounds)?.state.focus).toEqual({ row: 0, col: 0 })
    expect(gridKey(at(3, 2), { key: 'ArrowRight', mod: true }, bounds)?.state.focus).toEqual({ row: 3, col: 3 })
    expect(gridKey(at(3, 2), { key: 'End', mod: true }, bounds)?.state.focus).toEqual({ row: 9, col: 3 })
    expect(gridKey(at(8, 2), { key: 'PageDown' }, bounds)?.state.focus).toEqual({ row: 9, col: 2 })
  })

  it('extends a selection with shift and clears it with Escape', () => {
    const one = gridKey(at(1, 1), { key: 'ArrowDown', shift: true }, bounds)!.state
    const two = gridKey(one, { key: 'ArrowRight', shift: true }, bounds)!.state
    expect(rangeOf(two)).toEqual({ top: 1, left: 1, bottom: 2, right: 2 })
    const cleared = gridKey(two, { key: 'Escape' }, bounds)!
    expect(cleared.state.anchor).toBeNull()
    expect(gridKey(cleared.state, { key: 'Escape' }, bounds)?.action).toEqual({ type: 'blur' })
  })

  it('wraps Tab to the next row and starts editing by typing', () => {
    expect(gridKey(at(0, 3), { key: 'Tab' }, bounds)?.state.focus).toEqual({ row: 1, col: 0 })
    expect(gridKey(at(1, 0), { key: 'Tab', shift: true }, bounds)?.state.focus).toEqual({ row: 0, col: 3 })
    expect(gridKey(at(1, 1), { key: 'x' }, bounds)?.action).toEqual({ type: 'edit', text: 'x' })
    expect(gridKey(at(1, 1), { key: 'Enter' }, bounds)?.action).toEqual({ type: 'edit' })
    expect(gridKey(at(1, 1), { key: 'Enter', mod: true }, bounds)?.action).toEqual({ type: 'open' })
    expect(gridKey(at(1, 1), { key: 'Delete' }, bounds)?.action).toEqual({ type: 'clear' })
    expect(gridKey(at(1, 1), { key: 'c', mod: true }, bounds)).toBeNull()
    expect(rangeOf(gridKey(at(1, 1), { key: 'a', mod: true }, bounds)!.state)).toEqual({
      top: 0,
      left: 0,
      bottom: 9,
      right: 3,
    })
  })

  it('moves on after an edit like a spreadsheet', () => {
    expect(afterEdit(at(2, 2), 'enter', bounds).focus).toEqual({ row: 3, col: 2 })
    expect(afterEdit(at(9, 2), 'enter', bounds).focus).toEqual({ row: 9, col: 2 })
    expect(afterEdit(at(2, 3), 'tab', bounds).focus).toEqual({ row: 3, col: 0 })
    expect(afterEdit(at(2, 2), 'escape', bounds).focus).toEqual({ row: 2, col: 2 })
  })
})

describe('filters', () => {
  it('offers operators that fit the type', () => {
    expect(operatorsFor(status)).toContain('in_group')
    expect(operatorsFor(prop({ type: 'select', config: { options: [] } }))).not.toContain('in_group')
    expect(operatorsFor(prop({ type: 'files' }))).toEqual(['is_not_empty', 'is_empty'])
    expect(valueInput(null, 'contains')).toBe('text')
    expect(valueInput(prop({ type: 'date' }), 'within')).toBe('range')
    expect(valueInput(tags, 'is_empty')).toBe('none')
  })

  it('keeps values that still fit when the operator changes', () => {
    const c = { kind: 'condition' as const, field: 'st01', operator: 'equals' as const, value: 'done' }
    expect(changeOperator(c, status, 'any_of').value).toEqual(['done'])
    expect(changeOperator({ ...c, operator: 'any_of', value: ['done', 'todo'] }, status, 'equals').value).toBe('done')
    expect(changeOperator(c, status, 'in_group').value).toEqual([])
    expect(changeOperator(c, status, 'is_empty').value).toBeNull()
    expect(defaultCondition('d', prop({ type: 'date' })).value).toBe('today')
  })

  it('switches between chips and the nested editor', () => {
    const a = defaultCondition('title', null)
    expect(asChips(null)).toEqual([])
    expect(asChips(fromChips([a]))).toEqual([a])
    const nested: Filter = { kind: 'or', items: [a, a] }
    expect(asChips(nested)).toBeNull()
    expect(countConditions({ kind: 'and', items: [a, nested] })).toBe(3)
    const group = { kind: 'and' as const, items: [a, { kind: 'or' as const, items: [a, a] }] }
    expect(updateAt(group, [1, 0], null)).toEqual({ kind: 'and', items: [a, { kind: 'or', items: [a] }] })
    expect(tidy({ kind: 'and', items: [{ kind: 'or', items: [] }] })).toBeNull()
  })

  it('drops what no longer fits from a filter that only one person sees', () => {
    const on = (field: string, operator: string, value: unknown) =>
      ({ kind: 'condition', field, operator, value }) as FilterCondition
    const title = on('title', 'contains', 'a')
    const all: Filter = { kind: 'and', items: [title, on('st01', 'any_of', ['done', 'todo'])] }
    expect(fittingFilter(all, [status], null)).toBe(all)
    // The property is gone, then only one of the options, then it has another type.
    expect(fittingFilter(all, [], null)).toEqual({ kind: 'and', items: [title] })
    const left = [{ id: 'todo', name: 'To do', color: 'gray' as const, group: 'todo' as const }]
    const fewer = prop({ id: 'st01', type: 'status', config: { options: left, defaultOptionId: null } })
    expect(fittingFilter(all, [fewer], null)).toEqual({
      kind: 'and',
      items: [title, on('st01', 'any_of', ['todo'])],
    })
    expect(fittingFilter(all, [fewer], on('st01', 'equals', 'done'))).toBe(all)
    expect(fittingFilter(all, [prop({ id: 'st01', type: 'number' })], null)).toEqual({ kind: 'and', items: [title] })
    const nested: Filter = { kind: 'or', items: [{ kind: 'and', items: [on('gone', 'is_empty', null)] }] }
    expect(fittingFilter(nested, [status], null)).toBeNull()
    // Dates: what the server understands, also if only the API writes it.
    const due = prop({ id: 'due1', type: 'date' })
    for (const value of ['today', '2030-01-31', '+3d', 'end_of_month'])
      expect(fittingFilter(on('due1', 'equals', value), [due], null)).not.toBeNull()
    expect(fittingFilter(on('due1', 'equals', 'soon'), [due], null)).toBeNull()
    expect(fittingFilter(on('due1', 'within', 'this_week'), [due], null)).not.toBeNull()

    const sorts = [{ field: 'title', direction: 'asc' as const }]
    expect(fittingSorts(sorts, [])).toBe(sorts)
    expect(fittingSorts([...sorts, { field: 'gone', direction: 'desc' }], [status])).toEqual(sorts)
  })

  it('gives new rows the values of simple conditions', () => {
    const filter: Filter = {
      kind: 'and',
      items: [
        { kind: 'condition', field: 'st01', operator: 'equals', value: 'doing' },
        { kind: 'condition', field: 'tag1', operator: 'contains', value: 'aaaa' },
        { kind: 'condition', field: 'pe01', operator: 'any_of', value: ['me'] },
      ],
    }
    const person = prop({ id: 'pe01', type: 'person', config: { single: false, notify: true } })
    expect(valuesForNewRow(filter, [status, tags, person], 'u1')).toEqual({
      set: { st01: 'doing' },
      add: { tag1: ['aaaa'], pe01: ['u1'] },
    })
    expect(valuesForNewRow({ kind: 'or', items: filter.items }, [status], 'u1')).toEqual({ set: {}, add: {} })
  })
})

describe('dates', () => {
  it('counts days across month ends and builds month grids from Monday', () => {
    expect(addDays('2030-01-31', 1)).toBe('2030-02-01')
    expect(diffDays('2030-03-30', '2030-04-02')).toBe(3)
    expect(startOfWeek('2030-01-06')).toBe('2029-12-31')
    const grid = monthGrid('2030-02-14')
    expect(grid[0]![0]).toBe('2030-01-28')
    expect(grid.at(-1)!.at(-1)! >= '2030-02-28').toBe(true)
  })

  it('places entries over several days in separate lanes', () => {
    const week = Array.from({ length: 7 }, (_, i) => addDays('2030-01-07', i))
    const placed = layoutWeek(week, [
      { item: 'a', span: { start: '2030-01-05', end: '2030-01-08' } },
      { item: 'b', span: { start: '2030-01-08', end: '2030-01-08' } },
      { item: 'c', span: { start: '2030-01-10', end: '2030-01-20' } },
    ])
    const a = placed.find((p) => p.item === 'a')!
    const b = placed.find((p) => p.item === 'b')!
    const c = placed.find((p) => p.item === 'c')!
    expect([a.from, a.to, a.continuesBefore]).toEqual([0, 1, true])
    expect(b.lane).not.toBe(a.lane)
    expect([c.from, c.to, c.continuesAfter, c.lane]).toEqual([3, 6, true, 0])
  })

  it('moves and resizes spans and keeps times', () => {
    expect(shiftValue({ start: '2030-01-30', end: '2030-02-02' }, 3)).toEqual({
      start: '2030-02-02',
      end: '2030-02-05',
    })
    const values = { d: { start: '2030-01-01', end: null } }
    expect(spanOf(values, 'd', null)).toEqual({ start: '2030-01-01', end: '2030-01-01' })
    const date = prop({ id: 'd', type: 'date', config: { withTime: false, withEnd: true } })
    expect(spanChange(values, date, null, { start: '2030-01-02', end: '2030-01-04' })).toEqual({
      d: { start: '2030-01-02', end: '2030-01-04' },
    })
    expect(spanChange(values, date, null, { start: '2030-01-05', end: '2030-01-05' })).toEqual({
      d: { start: '2030-01-05', end: null },
    })
  })
})

describe('CSV', () => {
  it('reads both separators, quoted cells and other encodings, and keeps the bytes', async () => {
    const read = async (text: string, encoding: BufferEncoding = 'utf8') => {
      const bytes = Buffer.from(text, encoding)
      const file = await readCsvFile(new Blob([bytes]))
      expect(Buffer.from(file.bytes).equals(bytes)).toBe(true)
      return file.rows
    }
    expect(await read('﻿a;b\n"x;1";"say ""hi"""\n')).toEqual([
      ['a', 'b'],
      ['x;1', 'say "hi"'],
    ])
    expect(await read('a,b\r\n1,"two\nlines"')).toEqual([
      ['a', 'b'],
      ['1', 'two\nlines'],
    ])
    expect(await read('Müller;Köln', 'latin1')).toEqual([['Müller', 'Köln']])
    expect(await read('﻿Müller;Köln', 'utf16le')).toEqual([['Müller', 'Köln']])
    await expect(readCsvFile(new Blob([Uint8Array.of(0x4b, 0x94, 0x6c, 0x6e)]))).rejects.toThrow('CSV UTF-8')
  })

  it('guesses property types from the values', () => {
    expect(guessType(['1', '2,5', '1.000']).type).toBe('number')
    expect(guessType(['2030-01-01', '31.12.2030']).type).toBe('date')
    expect(guessType(['yes', 'no', 'yes']).type).toBe('checkbox')
    expect(guessType(['a@example.com']).type).toBe('email')
    expect(guessType(['open', 'closed', 'open', 'open', 'closed']).type).toBe('select')
    expect(guessType(['a, b', 'b', 'c', 'a']).type).toBe('multi_select')
    expect(guessType(['+49 30 1234567', '030 1234567']).type).toBe('phone')
    expect(guessType(['01067', '80331', '10115']).type).toBe('text')
    expect(guessType(['0,5', '+3', '-1.000,5']).type).toBe('number')
    expect(guessType(['some longer text', 'another one', 'third', 'fourth', 'fifth']).type).toBe('text')
    const { titleIndex, properties } = inferProperties([
      ['Amount', 'Title'],
      ['1', 'x'],
    ])
    expect(titleIndex).toBe(1)
    expect(properties.map((p) => [p.name, p.type])).toEqual([['Amount', 'number']])
  })
})
