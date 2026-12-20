import { VersionKind } from '@twigpage/schema/api'
import i18next from 'i18next'
import { beforeAll, describe, expect, it } from 'vitest'
import de from '../../i18n/de.json' with { type: 'json' }
import en from '../../i18n/en.json' with { type: 'json' }
import { authorLabels, errorKey, kindKey, versionTitle } from './labels.ts'

const t = i18next.getFixedT('en')

beforeAll(async () => {
  await i18next.init({ resources: { en: { translation: en }, de: { translation: de } }, lng: 'en' })
})

const person = (id: string, name: string) => ({ id, name, kind: 'person' as const, avatarUrl: null })

describe('version labels', () => {
  it('has a text for every kind of version in both languages', () => {
    for (const kind of VersionKind.options)
      for (const language of ['en', 'de']) {
        const text = i18next.getFixedT(language)(kindKey(kind))
        expect(text).not.toBe(kindKey(kind))
        expect(text.length).toBeGreaterThan(3)
      }
  })

  it('uses the name before the kind', () => {
    expect(versionTitle(t, { name: 'Release', kind: 'named' })).toBe('Release')
    expect(versionTitle(t, { name: null, kind: 'before_restore' })).toBe('Before a restore')
  })

  it('has a text for every error', () => {
    for (const error of [
      { type: 'network' },
      { type: 'forbidden' },
      { type: 'not-found' },
      { type: 'conflict' },
      { type: 'timeout', outcome: 'unknown' },
      { type: 'server', status: 500 },
    ] as const)
      expect(t(errorKey(error))).not.toBe(errorKey(error))
  })

  it('lists each author once and marks agents', () => {
    const alex = person('00000000-0000-4000-8000-000000000001', 'Alex Example')
    expect(
      authorLabels(t, [
        { user: alex, agent: false },
        { user: alex, agent: false },
        { user: alex, agent: true },
        { user: null, agent: true },
      ]),
    ).toEqual([
      { name: 'Alex Example', agent: false },
      { name: 'Alex Example', agent: true },
      { name: 'Agent', agent: true },
    ])
  })
})
