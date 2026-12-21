import { afterEach, describe, expect, it, vi } from 'vitest'
import { isUuid, newId, newIds } from './ids.ts'

describe('ids', () => {
  afterEach(() => vi.useRealTimers())

  it('makes ids of version 7 that PostgreSQL takes', () => {
    const id = newId()
    expect(isUuid(id)).toBe(true)
    expect(id[14]).toBe('7')
    expect('89ab').toContain(id[19])
  })

  it('ascends, also for far more ids than fit one millisecond', () => {
    const ids = Array.from({ length: 20_000 }, () => newId())
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toEqual([...ids].sort())
  })

  it('ascends within one millisecond, and when the clock goes back', () => {
    vi.useFakeTimers({ now: Date.now() + 60_000 })
    const first = [newId(), newId(), newId()]
    vi.setSystemTime(Date.now() - 5_000)
    const later = [newId(), newId()]
    expect([...first, ...later]).toEqual([...first, ...later].sort())
    expect(new Set([...first, ...later]).size).toBe(5)
  })

  it('carries the time of the clock', () => {
    const before = Date.now()
    vi.useFakeTimers({ now: before + 3_600_000 })
    const id = newId()
    expect(Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)).toBe(before + 3_600_000)
  })

  it('gives ids that are created together in ascending order, after the ids made before', () => {
    const before = newId()
    const ids = newIds(5_000)
    expect(ids).toHaveLength(5_000)
    expect([before, ...ids]).toEqual([before, ...ids].sort())
    expect(newId() > ids.at(-1)!).toBe(true)
  })
})
