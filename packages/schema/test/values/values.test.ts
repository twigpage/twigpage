import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PROPERTY_TYPES, type PropertyDefinition, ROLLUP_FUNCTIONS } from '../../src/api/index.ts'
import {
  compareDates,
  DATE_ALIASES,
  kindOf,
  localDateTime,
  OPERATORS,
  operatorsOf,
  optionNamed,
  parseBoolean,
  parseDate,
  parseNumber,
  parseUrl,
  validDatePoint,
  validEmail,
  validPhone,
} from '../../src/values/index.ts'
import { randomRuns } from '../markdown/seed.ts'

describe('numbers', () => {
  it.each([
    ['1,5', 1.5],
    ['1.5', 1.5],
    ['1.234,56', 1234.56],
    ['1,234.56', 1234.56],
    ['1.234.567', 1234567],
    ['1,234,567', 1234567],
    ['-3', -3],
    ['-3 €', -3],
    ['−3', -3],
    ['12 %', 12],
    ['€ 1.000,50', 1000.5],
    ['EUR 12', 12],
    ["1'000", 1000],
    ['1 234,5', 1234.5],
    ['1e3', 1000],
    ['-1.5E-3', -0.0015],
    ['1e400', null],
    ['.5', 0.5],
    ['5.', 5],
    ['abc', null],
    ['1,2,3', null],
    ['1.23.4', null],
    ['', null],
    [' ', null],
  ])('%s', (text, expected) => expect(parseNumber(text)).toBe(expected))
})

describe('dates', () => {
  it.each([
    ['2030-01-31', '2030-01-31'],
    ['31.01.2030', '2030-01-31'],
    ['31.1.30', '2030-01-31'],
    ['31.1.70', '1970-01-31'],
    ['1/31/2030', '2030-01-31'],
    ['31/1/2030', '2030-01-31'],
    ['31 January 2030', '2030-01-31'],
    ['31. März 2030', '2030-03-31'],
    ['1. Maerz 2030', '2030-03-01'],
    ['31 Jänner 2030', '2030-01-31'],
    ['March 31, 2030', '2030-03-31'],
    ['Jan 31st 2030', '2030-01-31'],
    ['29.02.2028', '2028-02-29'],
    ['31.01.2030 14:30', '2030-01-31T14:30:00Z'],
    ['31.01.2030 14:30:45', '2030-01-31T14:30:45Z'],
    ['31.01.2030, 14.30 Uhr', '2030-01-31T14:30:00Z'],
    ['1/31/2030 2:30 pm', '2030-01-31T14:30:00Z'],
    ['1/31/2030 12:00 am', '2030-01-31T00:00:00Z'],
    ['2030-01-31 10:00', '2030-01-31T10:00Z'],
    ['2030-01-31T14:30+01:00', '2030-01-31T14:30+01:00'],
    ['2030-01-31T14:30:00+0100', '2030-01-31T14:30:00+01:00'],
    ['30.02.2030', null],
    ['29.02.2030', null],
    ['31.01.2030 24:00', null],
    ['31.01.2030 23:59:60', null],
    ['2030-02-30T10:00:00Z', null],
    ['0999-01-01T10:00:00Z', null],
    ['0999-01-01', null],
    ['tomorrow', null],
    ['', null],
  ])('%s', (text, expected) => expect(parseDate(text)?.value.start ?? null).toBe(expected))

  it('reads ranges', () => {
    expect(parseDate('01.01.2030 → 05.01.2030')?.value).toEqual({ start: '2030-01-01', end: '2030-01-05' })
    expect(parseDate('01.01.2030 bis 05.01.2030')?.value).toEqual({ start: '2030-01-01', end: '2030-01-05' })
    expect(parseDate('2030-12-31 - 2031-01-01')?.value).toEqual({ start: '2030-12-31', end: '2031-01-01' })
    expect(parseDate('2030-01-05 - 2030-01-01')).toBeNull()
    expect(parseDate('2030-01-01 → 2030-01-02 → 2030-01-03')).toBeNull()
    expect(parseDate('2030-01-01 → nonsense')).toBeNull()
    expect(parseDate('2030-01-31T10:00:00Z')?.hasTime).toBe(true)
    expect(parseDate('2030-01-31 → 2030-02-01T10:00:00Z')?.hasTime).toBe(true)
  })

  it('checks stored date points', () => {
    expect(validDatePoint('2030-01-31')).toEqual({ ok: true, hasTime: false })
    expect(validDatePoint('2030-01-31T10:00:00.5+01:00')).toEqual({ ok: true, hasTime: true })
    expect(validDatePoint('2030-02-29')).toEqual({ ok: false, hasTime: false })
    expect(validDatePoint('2030-01-31T10:00:00')).toEqual({ ok: false, hasTime: false })
    expect(compareDates('2030-01-31', '2030-01-31T00:00:00Z')).toBe(0)
    expect(compareDates('2030-01-31', '2030-01-30T23:30:00Z')).toBeGreaterThan(0)
  })
})

describe('dates typed by a person, in their time zone', () => {
  const zone = process.env.TZ
  beforeAll(() => {
    process.env.TZ = 'Europe/Berlin'
  })
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  })

  it('reads times without a zone as local times', () => {
    expect(parseDate('31.01.2030 14:30', 'local')?.value.start).toBe('2030-01-31T14:30:00+01:00')
    expect(parseDate('31.07.2030 14:30', 'local')?.value.start).toBe('2030-07-31T14:30:00+02:00')
    expect(parseDate('2030-01-31 10:00', 'local')?.value.start).toBe('2030-01-31T10:00:00+01:00')
    expect(parseDate('2030-01-31T10:00:00Z', 'local')?.value.start).toBe('2030-01-31T10:00:00Z')
    expect(localDateTime('2030-01-31', 9, 5)).toBe('2030-01-31T09:05:00+01:00')
  })

  it('keeps seconds and fractions, as the server does', () => {
    expect(parseDate('31.01.2030 14:30:45', 'local')?.value.start).toBe('2030-01-31T14:30:45+01:00')
    expect(parseDate('2030-01-31T10:00:45.123', 'local')?.value.start).toBe('2030-01-31T10:00:45.123+01:00')
  })

  it('refuses what the server refuses', () => {
    expect(parseDate('31.01.2030 23:59:60', 'local')).toBeNull()
    expect(parseDate('2030-01-31T10:00:61', 'local')).toBeNull()
    expect(parseDate('2030-02-30T10:00:00Z', 'local')).toBeNull()
    expect(parseDate('0999-01-01T10:00:00Z', 'local')).toBeNull()
    expect(parseDate('31 Jänner 2030', 'local')?.value.start).toBe('2030-01-31')
  })

  it('orders a range of a day and a date-time as the server does, a day starting at midnight UTC', () => {
    // 23:30 UTC is already the 31st in Berlin, but the server counts the 31st from midnight UTC.
    expect(parseDate('2030-01-31 → 2030-01-30T23:30:00Z', 'local')).toBeNull()
    expect(parseDate('2030-01-31T00:30:00+01:00 → 2030-01-31', 'local')?.value).toEqual({
      start: '2030-01-31T00:30:00+01:00',
      end: '2030-01-31',
    })
  })

  it('never gives a value the server would refuse to store', () => {
    const { seed, runs } = randomRuns('values.test.ts', 3000)
    const p = (n: number) => String(n).padStart(2, '0')
    const point = fc
      .tuple(
        fc.integer({ min: 990, max: 2100 }),
        fc.integer({ min: 0, max: 13 }),
        fc.integer({ min: 0, max: 32 }),
        fc.option(
          fc.tuple(fc.integer({ min: 0, max: 25 }), fc.integer({ min: 0, max: 61 }), fc.integer({ min: -1, max: 61 })),
        ),
        fc.constantFrom('iso', 'de', 'en', ''),
        fc.constantFrom('', 'Z', '+05:30', '-0800'),
      )
      .map(([y, mo, d, time, form, offset]) => {
        const clock = time ? `${p(time[0])}:${p(time[1])}${time[2] < 0 ? '' : `:${p(time[2])}`}` : ''
        if (form === 'iso') return `${y}-${p(mo)}-${p(d)}${clock ? `T${clock}${offset}` : ''}`
        if (form === 'de') return `${d}.${mo}.${y}${clock ? ` ${clock}` : ''}`
        if (form === 'en') return `${mo}/${d}/${y}${clock ? ` ${clock}` : ''}`
        return `${d} jan ${y}${clock ? ` ${clock}` : ''}`
      })
    fc.assert(
      fc.property(point, fc.option(point), fc.constantFrom('utc' as const, 'local' as const), (a, b, zone) => {
        const parsed = parseDate(b === null ? a : `${a} → ${b}`, zone)
        if (!parsed) return
        const { start, end } = parsed.value
        for (const value of end === null ? [start] : [start, end]) {
          expect(validDatePoint(value).ok).toBe(true)
          expect(validDatePoint(value).hasTime).toBe(value.length > 10)
        }
        if (end !== null) expect(compareDates(start, end)).toBeLessThanOrEqual(0)
      }),
      { seed, numRuns: runs },
    )
  })
})

describe('checkboxes, links, addresses and phone numbers', () => {
  it.each([
    ['Ja', true],
    ['YES', true],
    ['x', true],
    ['1', true],
    ['✓', true],
    ['done', true],
    ['no', false],
    ['Nein', false],
    ['0', false],
    ['-', false],
    ['', false],
    ['maybe', null],
    ['2', null],
  ])('checkbox %s', (text, expected) => expect(parseBoolean(text)).toBe(expected))

  it('reads links', () => {
    expect(parseUrl('example.com/a')).toBe('https://example.com/a')
    expect(parseUrl(' https://example.com ')).toBe('https://example.com')
    expect(parseUrl('mailto:a@example.com')).toBe('mailto:a@example.com')
    expect(parseUrl('example.com:8080/x')).toBe('https://example.com:8080/x')
    expect(parseUrl('javascript:alert(1)')).toBeNull()
    expect(parseUrl('example.com/a b')).toBeNull()
    expect(parseUrl('example')).toBeNull()
    expect(parseUrl(`https://example.com/${'a'.repeat(2048)}`)).toBeNull()
  })

  it('checks addresses and phone numbers', () => {
    expect(validEmail('a.b+c@example.co.uk')).toBe(true)
    expect(validEmail('a@b')).toBe(false)
    expect(validEmail('a@example..com')).toBe(false)
    expect(validEmail('"a"@example.com')).toBe(false)
    expect(validEmail(`${'a'.repeat(320)}@example.com`)).toBe(false)
    expect(validPhone('+49 30 1234567')).toBe(true)
    expect(validPhone('(030) 123-45')).toBe(true)
    expect(validPhone('12')).toBe(false)
    expect(validPhone('call me')).toBe(false)
  })
})

describe('kinds and filter operators', () => {
  const definitions: PropertyDefinition[] = PROPERTY_TYPES.flatMap((type) =>
    type === 'rollup'
      ? ROLLUP_FUNCTIONS.map(
          (fn) =>
            ({ type, config: { relationId: 'r', propertyId: 'p', function: fn } }) as unknown as PropertyDefinition,
        )
      : [{ type, config: { options: [] } } as unknown as PropertyDefinition],
  )

  it('gives every type a kind with operators', () => {
    expect(kindOf(null)).toBe('text')
    for (const def of definitions) expect(OPERATORS[kindOf(def)].length).toBeGreaterThan(0)
    const rollup = (fn: string) => kindOf({ type: 'rollup', config: { function: fn } } as unknown as PropertyDefinition)
    expect([rollup('sum'), rollup('percent_checked'), rollup('earliest'), rollup('show_unique')]).toEqual([
      'number',
      'number',
      'date',
      'list',
    ])
  })

  it('offers status groups only for status properties', () => {
    for (const def of definitions) expect(operatorsOf(def).includes('in_group')).toBe(def.type === 'status')
    expect(operatorsOf(null)[0]).toBe('contains')
  })

  it('takes other names of date operators, last', () => {
    const date = operatorsOf({ type: 'date', config: { withTime: false, withEnd: false } })
    expect(date.slice(-DATE_ALIASES.length)).toEqual(DATE_ALIASES)
    expect(date[0]).toBe('on')
  })
})

describe('options by name', () => {
  const options = [
    { id: 'red1', name: 'Red' },
    { id: 'red2', name: 'red' },
    { id: 'long', name: 'x'.repeat(200) },
  ]

  it('prefers the exact name, then the first that differs only in case', () => {
    expect(optionNamed(options, 'red')?.id).toBe('red2')
    expect(optionNamed(options, ' Red ')?.id).toBe('red1')
    expect(optionNamed(options, 'RED')?.id).toBe('red1')
    expect(optionNamed(options, 'Blue')).toBeUndefined()
    expect(optionNamed(options, '  ')).toBeUndefined()
  })

  it('cuts names to the longest an option can have, as a conversion does', () => {
    expect(optionNamed(options, 'x'.repeat(250))?.id).toBe('long')
  })
})
