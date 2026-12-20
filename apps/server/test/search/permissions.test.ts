import type { SearchResult, TitleHit } from '@twigpage/schema/api'
import { expect } from 'vitest'
import { createTestApp, type TestApp } from '../harness.ts'
import { fakeServices } from '../pages/fakes.ts'
import { buildWorld, describePermissionCases, type PermissionAdapter, type Subject } from '../permissions/cases.ts'

async function search(subject: Subject, q: string, limit = 100): Promise<string[]> {
  const reply = await subject.request<SearchResult>('GET', `/search?q=${encodeURIComponent(q)}&limit=${limit}`)
  if (reply.status === 401) return []
  if (reply.status !== 200) throw new Error(`Search answered ${reply.status}`)
  // The total comes from SQL and must not count hidden pages either.
  expect(reply.body.total).toBe(reply.body.hits.length)
  return reply.body.hits.map((hit) => hit.page.id)
}

const fullText: PermissionAdapter = {
  async canRead(subject, pageId, world) {
    const key = world.keyOf(pageId)!
    return (await search(subject, world.word(key))).includes(pageId)
  },
  listVisible: (subject, world) => search(subject, world.marker),
}

async function titles(subject: Subject, q: string): Promise<string[]> {
  const reply = await subject.request<TitleHit[]>('GET', `/search/titles?q=${encodeURIComponent(q)}&limit=50`)
  if (reply.status === 401) return []
  if (reply.status !== 200) throw new Error(`Title search answered ${reply.status}`)
  return reply.body.map((hit) => hit.id)
}

const titleSearch: PermissionAdapter = {
  async canRead(subject, pageId, world) {
    return (await titles(subject, `Page ${world.keyOf(pageId)}`)).includes(pageId)
  },
  // Without text the quick switcher lists the pages opened or changed last: all of the world fits in.
  listVisible: (subject) => titles(subject, ''),
}

const apps: TestApp[] = []
const setup = async () => {
  const app = await createTestApp({ services: fakeServices().services })
  apps.push(app)
  return buildWorld(app)
}
const close = async () => {
  for (const app of apps.splice(0)) await app.close()
}

describePermissionCases('search', fullText, setup, { close })
describePermissionCases('title search', titleSearch, setup, { close })

const realApps: TestApp[] = []
const realSetup = async () => {
  const app = await createTestApp()
  realApps.push(app)
  return buildWorld(app)
}
const realClose = async () => {
  for (const app of realApps.splice(0)) await app.close()
}
describePermissionCases('search with the real services', fullText, realSetup, { close: realClose })
