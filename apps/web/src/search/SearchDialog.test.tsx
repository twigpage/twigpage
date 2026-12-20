import { fireEvent, render, screen } from '@testing-library/react'
import type { SearchHit, SearchResult } from '@twigpage/schema/api'
import i18next from 'i18next'
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { browserFeatures, cleanScreen, fakeServer, screenParts, settled } from '../../test/dialogs.tsx'
import { useUi } from '../shell/ui-store.ts'
import { SearchDialog } from './SearchDialog.tsx'

const id = (n: number) => `00000000-0000-7000-8000-00000000001${n}`
const hit = (n: number, title: string, match: SearchHit['match'], missing?: string[]): SearchHit => ({
  page: { id: id(n), title, icon: null, spaceId: id(0), kind: 'page', databaseId: null },
  breadcrumbs: [],
  snippet: `The <<garden>> planner, page ${n}`,
  match,
  ...(missing ? { missing } : {}),
  updatedAt: '2030-01-01T00:00:00.000Z',
})

beforeAll(browserFeatures)
afterEach(async () => {
  cleanScreen()
  await i18next.changeLanguage('en')
})

let result: SearchResult
beforeEach(() => {
  fakeServer((method, path) => {
    if (method !== 'GET') return undefined
    if (path.startsWith('/search/titles')) return []
    if (path.startsWith('/search')) return result
    return []
  })
  useUi.setState({ dialog: 'search' })
})

const searchFor = async (q: string) => {
  const parts = screenParts()
  render(
    <parts.Screen>
      <SearchDialog />
    </parts.Screen>,
  )
  await settled(() => {})
  fireEvent.change(screen.getByTestId('search-input'), { target: { value: q } })
  await settled(() => new Promise((resolve) => setTimeout(resolve, 300)))
  await settled(() => {})
}

it('marks hits that have only some of the words, with the words they miss', async () => {
  result = {
    total: 2,
    hits: [hit(1, 'Planner', 'complete'), hit(2, 'Help', 'partial', ['internet', 'connection'])],
  }
  await searchFor('garden planner internet connection')
  expect(screen.getAllByTestId('search-result')).toHaveLength(2)
  const marks = screen.getAllByTestId('search-not-all-words')
  expect(marks.map((mark) => mark.textContent)).toEqual(['Not all words found, missing: internet, connection'])
})

it('says it in German too, also without the missing words', async () => {
  await i18next.changeLanguage('de')
  result = { total: 1, hits: [hit(3, 'Hilfe', 'partial')] }
  await searchFor('Garten ohne Internet')
  expect(screen.getByTestId('search-not-all-words').textContent).toBe('Nicht alle Wörter gefunden')
  result = { total: 1, hits: [hit(4, 'Hilfe', 'partial', ['internet'])] }
  cleanScreen()
  await searchFor('Garten Internet')
  expect(screen.getByTestId('search-not-all-words').textContent).toBe('Nicht alle Wörter gefunden, es fehlt: internet')
})
