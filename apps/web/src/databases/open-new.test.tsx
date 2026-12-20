import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { database, ME, SPACE } from '../../test/fake-server.ts'
import '../i18n/index.ts'
import { DatabaseContext } from './context.tsx'
import { useOpenNew } from './open-new.ts'

const env = { database: database([]), spaceId: SPACE, canEdit: true, me: ME, compact: false, openRow: vi.fn() }
const All = ({ children }: { children: ReactNode }) => (
  <MemoryRouter>
    <DatabaseContext value={env}>{children}</DatabaseContext>
  </MemoryRouter>
)
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('a new row for another day is not swallowed while the first is on its way', async () => {
  const { result } = renderHook(() => useOpenNew(), { wrapper: All })
  const made: string[] = []
  void result.current('day 2030-01-07', () => {
    made.push('Monday')
    return new Promise(() => {})
  })
  await settle(3000)
  void result.current('day 2030-01-08', async () => {
    made.push('Tuesday')
    return null
  })
  // A double click on Tuesday creates one row.
  void result.current('day 2030-01-08', async () => {
    made.push('Tuesday again')
    return null
  })
  await settle()
  expect(made).toEqual(['Monday', 'Tuesday'])
})
