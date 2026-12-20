import { describe, expect, it } from 'vitest'
import {
  CsvError,
  decodeCsv,
  joinList,
  parseCsv,
  protectCell,
  splitList,
  toCsv,
  unprotectCell,
} from '../../src/csv/index.ts'

describe('cells that could be formulas', () => {
  it('protects what a spreadsheet would run', () => {
    for (const text of [
      '=1+1',
      '+cmd|x',
      '-2+3',
      '@SUM(A1)',
      '\t=1',
      '\r=1',
      '\n=1',
      '|x',
      '%x',
      '＝1',
      '＋1',
      '－1',
      '＠A',
      '- a list item',
      '-5 degrees',
      '+49-30-1234567',
      '+49(30)1234567',
      '+49 30 1234567 =1+1',
      '-5+A1',
      '+1 2!A1',
    ])
      expect(protectCell(text), text).toBe(`'${text}`)
  })

  it('leaves numbers and phone numbers usable', () => {
    for (const text of [
      '-5',
      '-1.234,56',
      '+3',
      '-5 %',
      '+49 30 1234567',
      '+49 (30) 123-45',
      '+4930123456',
      '030 1',
      'a-b',
    ])
      expect(protectCell(text), text).toBe(text)
  })

  it('gives every text back', () => {
    for (const text of ["'quoted'", "'=1", "''=1", "'", "''", "'-5", '-5', '=x', "'+49 30 12", '+49 30 12', "'a", '']) {
      expect(unprotectCell(protectCell(text)), text).toBe(text)
      expect(protectCell(text), text).not.toMatch(/^=/)
    }
  })
})

describe('lists in a cell', () => {
  it('reads back what it writes', () => {
    for (const names of [['a', 'b'], ['a, b', 'c'], ['say "hi"'], ['x;y', '24" screen', 'two\nlines'], []])
      expect(splitList(joinList(names))).toEqual(names)
  })

  it('reads lists that people type', () => {
    expect(splitList('a, b; c\n d,,')).toEqual(['a', 'b', 'c', 'd'])
    expect(splitList('24" screen, 27" screen')).toEqual(['24" screen', '27" screen'])
    expect(splitList('"a, b" , "c"')).toEqual(['a, b', 'c'])
    expect(splitList('"open, b')).toEqual(['"open', 'b'])
  })
})

describe('tables', () => {
  it('reads back what it writes', () => {
    const rows = [
      ['Title', '=Name', 'a;b'],
      ['say "hi"', 'two\nlines', ' spaces '],
      ['', '', ''],
      ["'=1", '\ttab', '-'],
      ['x', '', '  '],
    ]
    expect(parseCsv(toCsv(rows))).toEqual(rows)
    expect(toCsv([[1, -2.5, null]])).toBe('﻿1,-2.5,\r\n')
  })

  it('finds the separator outside of quotes, and reads tabs', () => {
    expect(parseCsv('"a;b;c;d",e\n1,2')).toEqual([
      ['a;b;c;d', 'e'],
      ['1', '2'],
    ])
    expect(parseCsv('a\tb, c\n1\t2')).toEqual([
      ['a', 'b, c'],
      ['1', '2'],
    ])
  })

  it('trims cells without quotes and leaves out empty rows', () => {
    expect(parseCsv('a , b\r\n 1,  " 2 " \r\n,\r\n\r\n')).toEqual([
      ['a', 'b'],
      ['1', ' 2 '],
    ])
  })

  it('refuses a table that is too large or ends in a cell', () => {
    expect(() => parseCsv('a\n1\n2', { maxRows: 1 })).toThrow('At most 1 rows')
    expect(() => parseCsv('a,b', { maxColumns: 1 })).toThrow('At most 1 columns')
    expect(() => parseCsv('a\n"1')).toThrow(CsvError)
  })
})

describe('encodings', () => {
  const utf16 = (text: string, bigEndian = false) => {
    const bytes = Buffer.from(text, 'utf16le')
    return new Uint8Array(bigEndian ? bytes.swap16() : bytes)
  }
  const bytes = (...parts: (string | number)[]) =>
    Uint8Array.from(parts.flatMap((part) => (typeof part === 'number' ? [part] : [...Buffer.from(part, 'latin1')])))
  const TEXT = 'Name;Stadt\nMüller;Köln\n'

  it('follows a byte order mark', () => {
    expect(decodeCsv(Buffer.from(`﻿${TEXT}`))).toEqual({ text: TEXT, encoding: 'utf-8', guessed: false })
    expect(decodeCsv(utf16(`﻿${TEXT}`))).toEqual({ text: TEXT, encoding: 'utf-16le', guessed: false })
    expect(decodeCsv(utf16(`﻿${TEXT}`, true), 'utf-8')).toEqual({
      text: TEXT,
      encoding: 'utf-16be',
      guessed: false,
    })
  })

  it('follows the charset of the request', () => {
    expect(decodeCsv(bytes(TEXT), 'ISO-8859-1')).toEqual({ text: TEXT, encoding: 'windows-1252', guessed: false })
    expect(decodeCsv(bytes('Nov', 0xe1, 'k,', 0xb9), 'windows-1250').text).toBe('Novák,ą')
    expect(() => decodeCsv(bytes(TEXT), 'utf-8')).toThrow('CSV UTF-8')
    expect(() => decodeCsv(bytes(TEXT), 'no-such-charset')).toThrow(CsvError)
  })

  it('recognises UTF-8, UTF-16 and Windows-1252 without a mark', () => {
    expect(decodeCsv(Buffer.from(TEXT))).toEqual({ text: TEXT, encoding: 'utf-8', guessed: false })
    expect(decodeCsv(utf16(TEXT))).toEqual({ text: TEXT, encoding: 'utf-16le', guessed: true })
    expect(decodeCsv(utf16(TEXT, true))).toEqual({ text: TEXT, encoding: 'utf-16be', guessed: true })
    expect(decodeCsv(bytes(TEXT))).toEqual({ text: TEXT, encoding: 'windows-1252', guessed: true })
  })

  it('reads the languages that Windows-1252 is for', () => {
    const letters =
      'Straße, Öl, ÄRGER, créée, garçon, œuvre, señor, ¿qué?, coração, irmã, limões, Ålborg, smørrebrød, Báez, Juárez, Seán, '
    const signs = '120 m², 3 m³, 5 €, 20 °C, ½, „so“, l’été, a – b, 3×4, Müller & Söhne®, §§ 5, 6'
    const text = letters + signs
    const encoded = bytes(
      ...[...text].flatMap((ch) => {
        const own: Record<string, number> = { œ: 0x9c, '€': 0x80, '„': 0x84, '“': 0x93, '’': 0x92, '–': 0x96 }
        return own[ch] ?? ch
      }),
    )
    expect(decodeCsv(encoded).text).toBe(text)
  })

  it('refuses what would be read wrongly', () => {
    const files = {
      'German from DOS': bytes('M', 0x81, 'ller'),
      'German from DOS, other letters': bytes('K', 0x94, 'ln'),
      'German from DOS, a street': bytes('Stra', 0xe1, 'e'),
      'German from an old Mac': bytes('M', 0x9f, 'ller'),
      'Spanish from an old Mac': bytes('Title\rEspa', 0x96, 'a\r'),
      Polish: bytes('by', 0xb3),
      'Polish, other letters': bytes(0xb3, 0xf3, 'd', 0x9f),
      Czech: bytes(0x8e, 'i', 0x9e, 'kov'),
      Turkish: bytes('da', 0xf0),
      Russian: bytes(0xcc, 0xee, 0xf1, 0xea, 0xe2, 0xe0),
      Greek: bytes(0xc1, 0xe8, 0xde, 0xed, 0xe1),
      Korean: bytes('Title,Name\n', 0xc7, 0xd1, 0xb1, 0xb9, 0xbe, 0xee),
      Japanese: bytes(0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea),
      'something else': bytes('a', 0, 0, 0, 'b'),
    }
    for (const [name, file] of Object.entries(files)) expect(() => decodeCsv(file), name).toThrow('CSV UTF-8')
  })
})
