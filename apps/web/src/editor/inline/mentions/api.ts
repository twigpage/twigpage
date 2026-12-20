import { type CreatePage, Page, type RelatedPage, SearchResult, UserRef } from '@twigpage/schema/api'
import { z } from 'zod'
import { request } from '../../../api/client.ts'

/** Requests of the mention menus. Kept here so the routes are named in one place. */
export const mentionApi = {
  searchPages: (q: string, signal?: AbortSignal) =>
    request('GET', '/search', SearchResult, { query: { q, titlesOnly: true, limit: 8 }, signal }),
  findPeople: (query: string, signal?: AbortSignal) =>
    request('GET', '/users', z.array(UserRef), { query: { query }, signal }),
  people: (ids: readonly string[], signal?: AbortSignal) =>
    request('GET', '/users', z.array(UserRef), { query: { ids: ids.join(',') }, signal }),
  createPage: (body: CreatePage) => request('POST', '/pages', Page, { body }),
}

export type PageHit = RelatedPage

/** Collects the ids asked for in one tick and loads the names of all of them with one request. */
export function createBatcher<T>(load: (ids: string[]) => Promise<Map<string, T>>, max = 100) {
  let pending = new Map<string, { resolve: (value: T | null) => void; reject: (error: unknown) => void }[]>()
  let scheduled = false
  const flush = async () => {
    scheduled = false
    const batch = pending
    pending = new Map()
    const ids = [...batch.keys()]
    for (let i = 0; i < ids.length; i += max) {
      const chunk = ids.slice(i, i + max)
      try {
        const found = await load(chunk)
        for (const id of chunk) for (const waiter of batch.get(id)!) waiter.resolve(found.get(id) ?? null)
      } catch (error) {
        for (const id of chunk) for (const waiter of batch.get(id)!) waiter.reject(error)
      }
    }
  }
  return (id: string): Promise<T | null> =>
    new Promise((resolve, reject) => {
      const waiters = pending.get(id) ?? []
      waiters.push({ resolve, reject })
      pending.set(id, waiters)
      if (!scheduled) {
        scheduled = true
        queueMicrotask(() => void flush())
      }
    })
}

export const loadPerson = createBatcher<UserRef>(async (ids) => {
  const people = await mentionApi.people(ids)
  return new Map(people.map((person) => [person.id, person]))
})
