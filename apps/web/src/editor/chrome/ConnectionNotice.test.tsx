import { MantineProvider } from '@mantine/core'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { encodeLostWords } from '@twigpage/schema/editor'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18next } from '../../i18n/index.ts'
import { connectPage, type PageConnection } from '../collab/connection.ts'
import { ConnectionNotice } from './ConnectionNotice.tsx'

const copied: string[] = []
vi.mock('../../lib/clipboard.ts', () => ({ copyText: async (text: string) => void copied.push(text) }))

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

let connection: PageConnection
beforeEach(() => {
  copied.length = 0
  connection = connectPage('page', { url: 'ws://127.0.0.1:9' })
  render(
    <MantineProvider>
      <QueryClientProvider client={new QueryClient()}>
        <ConnectionNotice connection={connection} />
      </QueryClientProvider>
    </MantineProvider>,
  )
})
afterEach(async () => {
  cleanup()
  connection.destroy()
  await i18next.changeLanguage('en')
})

const serverSays = (id: string, text: string) =>
  act(() => connection.provider.receiveStateless(encodeLostWords({ id, text })))
const notice = () => screen.queryByTestId('editor-displaced')

describe('words without a place on the page', () => {
  it('are shown with a button that copies them, and then go away', async () => {
    expect(notice()).toBeNull()
    serverSays('a', 'IMPORTANT words')
    serverSays('b', 'and more')
    expect(notice()?.textContent).toContain('The block in which you were typing was moved or removed by somebody else.')
    expect(screen.getByTestId('displaced-words').textContent).toBe('IMPORTANT words\nand more')
    await act(async () => void fireEvent.click(screen.getByTestId('copy-unsent')))
    expect(copied).toEqual(['IMPORTANT words\nand more'])
    expect(notice()).toBeNull()
  })

  it('can be closed, and are named in the language of the person', async () => {
    await act(() => i18next.changeLanguage('de'))
    serverSays('a', 'WICHTIG')
    expect(notice()?.textContent).toContain('Diese Wörter stehen nicht auf der Seite')
    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Schließen' })))
    expect(notice()).toBeNull()
  })
})
