import { MantineProvider } from '@mantine/core'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { Me, Page } from '@twigpage/schema/api'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import '../i18n/index.ts'
import { ApiError } from '../api/errors.ts'
import { keys } from '../api/queries.ts'
import { CurrentUserContext } from '../app/current-user.ts'
import { setUnsent } from '../lib/unsent.ts'
import { PageView } from './PageView.tsx'

const load = vi.fn<() => Promise<Page>>()
vi.mock('../api/client.ts', () => ({
  api: { page: () => load(), visit: async () => ({}), spaces: async () => [], instance: async () => ({}) },
}))
// The parts around the content have their own tests. The editor is a field that forgets its text when it is closed.
vi.mock('../editor/PageEditor.tsx', () => ({ PageEditor: () => <input aria-label="editor" /> }))
vi.mock('../databases/DatabasePage.tsx', () => ({ DatabasePage: () => null }))
vi.mock('../databases/row/RowProperties.tsx', () => ({ RowProperties: () => null }))
vi.mock('../shell/TopBar.tsx', () => ({ TopBar: () => null }))
vi.mock('./PageHeader.tsx', () => ({ PageHeader: () => null }))
vi.mock('./Backlinks.tsx', () => ({ Backlinks: () => null }))

beforeAll(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
})

const page = { id: 'p1', title: 'Plan', kind: 'page', spaceId: 's1', role: 'edit', breadcrumbs: [] } as unknown as Page
const me = { user: { id: 'u1', name: 'Ada' }, isAdmin: false } as unknown as Me
let client: QueryClient
beforeEach(() => {
  load.mockReset()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(() => {
  cleanup()
  setUnsent('text', null)
})

/** Asks the server again and lets the screen take over the result, which happens a moment after the answer. */
const loadAgain = () =>
  act(async () => {
    await client.invalidateQueries({ queryKey: keys.page('p1') })
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

async function show() {
  render(
    <MantineProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <CurrentUserContext value={me}>
            <PageView pageId="p1" />
          </CurrentUserContext>
        </MemoryRouter>
      </QueryClientProvider>
    </MantineProvider>,
  )
}

describe('PageView', () => {
  it('keeps the open editor when loading the page again fails', async () => {
    load.mockResolvedValueOnce(page)
    await show()
    const editor = await screen.findByLabelText<HTMLInputElement>('editor')
    fireEvent.change(editor, { target: { value: 'not sent yet' } })
    load.mockRejectedValueOnce(new ApiError('internal', 'The database restarts', 503))
    await loadAgain()
    expect(client.getQueryState(keys.page('p1'))?.status).toBe('error')
    expect(screen.getByLabelText<HTMLInputElement>('editor').value).toBe('not sent yet')
  })

  it('offers another attempt when the page was never loaded', async () => {
    load.mockRejectedValueOnce(new ApiError('internal', 'The database restarts', 503))
    await show()
    const retry = await screen.findByRole('button')
    load.mockResolvedValueOnce(page)
    fireEvent.click(retry)
    expect(await screen.findByLabelText('editor')).toBeTruthy()
  })

  it('closes the page when access was withdrawn', async () => {
    load.mockResolvedValueOnce(page)
    await show()
    await screen.findByLabelText('editor')
    load.mockRejectedValueOnce(new ApiError('not_found', 'Not found', 404))
    await loadAgain()
    expect(screen.queryByLabelText('editor')).toBeNull()
  })

  it('keeps the page when access was withdrawn before everything was saved, also after the text was copied', async () => {
    load.mockResolvedValueOnce(page)
    await show()
    const editor = await screen.findByLabelText<HTMLInputElement>('editor')
    fireEvent.change(editor, { target: { value: 'not sent yet' } })
    act(() => setUnsent('text', { kind: 'text', pageId: 'p1', fate: 'refused' }))
    load.mockRejectedValueOnce(new ApiError('not_found', 'Not found', 404))
    await loadAgain()
    expect(screen.getByLabelText<HTMLInputElement>('editor').value).toBe('not sent yet')
    act(() => setUnsent('text', null))
    expect(screen.getByLabelText<HTMLInputElement>('editor').value).toBe('not sent yet')
    // Access is back: the page starts again, with a new connection.
    load.mockResolvedValueOnce(page)
    await loadAgain()
    expect(screen.getByLabelText<HTMLInputElement>('editor').value).toBe('')
  })
})
