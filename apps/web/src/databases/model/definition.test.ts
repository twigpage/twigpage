import type { PropertyDefinition } from '@twigpage/schema/api'
import { expect, it } from 'vitest'
import { lostOptions, rebaseDefinition } from './definition.ts'

const option = (id: string, name: string, color = 'gray') => ({ id, name, color })
const select = (...options: ReturnType<typeof option>[]) =>
  ({ type: 'select', config: { options } }) as PropertyDefinition

it('keeps the options of both, and both changes of one option', () => {
  const before = select(option('a', 'Low'), option('b', 'High'))
  const mine = select(option('a', 'Low', 'red'), option('b', 'High'), option('m', 'Mine'))
  const now = select(option('a', 'Lowest'), option('t', 'Theirs'))
  expect(rebaseDefinition(before, mine, now)).toEqual(
    select(option('a', 'Lowest', 'red'), option('t', 'Theirs'), option('m', 'Mine')),
  )
})

it('carries what others changed over to a new type', () => {
  const before = select(option('a', 'Low'), option('b', 'High'))
  const mine = {
    type: 'status',
    config: {
      options: [
        { ...option('a', 'Low'), group: 'todo' },
        { ...option('b', 'High'), group: 'done' },
      ],
      defaultOptionId: 'a',
    },
  } as PropertyDefinition
  const now = select(option('a', 'Lowest'), option('b', 'High'), option('t', 'Theirs'))
  expect(rebaseDefinition(before, mine, now)).toEqual({
    type: 'status',
    config: {
      options: [
        { ...option('a', 'Lowest'), group: 'todo' },
        { ...option('b', 'High'), group: 'done' },
        { ...option('t', 'Theirs'), group: 'todo' },
      ],
      defaultOptionId: 'a',
    },
  })
})

it('carries own options over to the type that somebody else has chosen', () => {
  const before = select(option('a', 'Low'), option('b', 'High'))
  const mine = select(option('a', 'Lower'), option('b', 'High'), option('m', 'Mine'))
  const now = {
    type: 'status',
    config: { options: [{ ...option('b', 'High'), group: 'done' }], defaultOptionId: 'b' },
  } as PropertyDefinition
  const result = rebaseDefinition(before, mine, now)
  expect(result).toEqual({
    type: 'status',
    config: {
      options: [
        { ...option('b', 'High'), group: 'done' },
        { ...option('m', 'Mine'), group: 'todo' },
      ],
      defaultOptionId: 'b',
    },
  })
  expect(lostOptions(before, mine, result)).toEqual(['Lower'])
  expect(lostOptions(before, mine, { type: 'text', config: {} })).toEqual(['Lower', 'Mine'])
  expect(lostOptions(before, before, { type: 'text', config: {} })).toEqual([])
})

it('keeps the options of others also when both have chosen another type', () => {
  const before = select(option('a', 'Low'))
  const mine = { type: 'multi_select', config: { options: [option('a', 'Low')] } } as PropertyDefinition
  const now = {
    type: 'status',
    config: {
      options: [
        { ...option('a', 'Low'), group: 'todo' },
        { ...option('t', 'Theirs'), group: 'done' },
      ],
      defaultOptionId: null,
    },
  } as PropertyDefinition
  expect(rebaseDefinition(before, mine, now)).toEqual({
    type: 'multi_select',
    config: { options: [option('a', 'Low'), option('t', 'Theirs')] },
  })
})

it('never leaves a status with a default that somebody else has removed', () => {
  const status = (defaultOptionId: string | null, ...options: ReturnType<typeof option>[]) =>
    ({
      type: 'status',
      config: { options: options.map((o) => ({ ...o, group: 'todo' })), defaultOptionId },
    }) as PropertyDefinition
  const [a, b] = [option('a', 'Low'), option('b', 'High')]
  expect(rebaseDefinition(status(null, a, b), status('b', a, b), status(null, a))).toEqual(status(null, a))
})

it('follows a new type of somebody else, unless the person has chosen one too', () => {
  const before = select(option('a', 'Low'))
  const now = { type: 'text', config: {} } as PropertyDefinition
  expect(rebaseDefinition(before, select(option('a', 'Lower')), now)).toEqual(now)
  const number = { type: 'number', config: { format: 'plain', decimals: null } } as PropertyDefinition
  expect(rebaseDefinition(before, number, now)).toEqual(number)
})
