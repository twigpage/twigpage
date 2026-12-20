import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiError } from '../api/errors.ts'
import { accessGone, showsError } from './query-state.ts'

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
afterEach(() => client.clear())

/** The state a screen sees after a first load and a reload that answer as given. */
async function stateAfter(first: () => Promise<string>, second: () => Promise<string>) {
  let answer = first
  const observer = new QueryObserver(client, { queryKey: ['db'], queryFn: () => answer() })
  const stop = observer.subscribe(() => {})
  await observer.refetch()
  answer = second
  await observer.refetch()
  stop()
  return observer.getCurrentResult()
}

const ok = async () => 'database'
const restart = async (): Promise<string> => {
  throw new ApiError('internal', 'The database restarts', 503)
}

describe('query states of database screens', () => {
  it('keeps the open view when a reload fails, as React Query keeps the data with isError', async () => {
    const state = await stateAfter(ok, restart)
    expect(state.isError).toBe(true)
    expect(state.data).toBe('database')
    expect(showsError(state)).toBe(false)
  })

  it('shows the error when nothing was loaded yet', async () => {
    const state = await stateAfter(restart, restart)
    expect(showsError(state)).toBe(true)
    expect(accessGone(state)).toBe(false)
  })

  it('closes when the database is gone or no longer readable', async () => {
    for (const code of ['not_found', 'forbidden'] as const) {
      const state = await stateAfter(ok, async () => {
        throw new ApiError(code, 'No', code === 'forbidden' ? 403 : 404)
      })
      expect(accessGone(state)).toBe(true)
      expect(showsError(state)).toBe(true)
    }
  })
})
