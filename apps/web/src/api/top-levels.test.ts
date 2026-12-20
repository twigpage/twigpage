import type { TopLevel } from '@twigpage/schema/api'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from './errors.ts'
import { loadTopLevel } from './top-levels.ts'

const topLevels = vi.fn<(ids: readonly string[]) => Promise<TopLevel[]>>()
vi.mock('./client.ts', () => ({ api: { topLevels: (ids: readonly string[]) => topLevels(ids) } }))

const page = (spaceId: string) => ({ id: `page of ${spaceId}`, spaceId }) as unknown as TopLevel['pages'][number]

beforeEach(() => {
  topLevels.mockReset()
  topLevels.mockImplementation(async (ids) => ids.map((spaceId) => ({ spaceId, pages: [page(spaceId)] })))
})

describe('loadTopLevel', () => {
  it('asks once for everything that is wanted in the same moment', async () => {
    const levels = await Promise.all(['a', 'b', 'a'].map(loadTopLevel))
    expect(levels.map((pages) => pages[0]?.spaceId)).toEqual(['a', 'b', 'a'])
    expect(topLevels.mock.calls).toEqual([[['a', 'b']]])
    await loadTopLevel('a')
    expect(topLevels).toHaveBeenCalledTimes(2)
  })

  it('splits what is more than the server accepts', async () => {
    await Promise.all(Array.from({ length: 230 }, (_, i) => loadTopLevel(`s${i}`)))
    expect(topLevels.mock.calls.map(([ids]) => ids.length)).toEqual([100, 100, 30])
  })

  it('reports a space that is missing in the answer, and every space when the request fails', async () => {
    topLevels.mockResolvedValueOnce([{ spaceId: 'a', pages: [] }])
    const [a, hidden] = await Promise.allSettled([loadTopLevel('a'), loadTopLevel('hidden')])
    expect(a).toEqual({ status: 'fulfilled', value: [] })
    expect(hidden).toMatchObject({ status: 'rejected', reason: { code: 'not_found' } })
    topLevels.mockRejectedValueOnce(new ApiError('network', 'Offline', 0))
    const failed = await Promise.allSettled([loadTopLevel('a'), loadTopLevel('b')])
    expect(failed.map((result) => result.status)).toEqual(['rejected', 'rejected'])
  })
})
