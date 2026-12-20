import type { ClientEvent } from '@twigpage/schema/api'
import { describe, expect, it } from 'vitest'
import { systemActor } from '../../src/core/actor.ts'
import {
  CASES,
  describePermissionCases,
  PAGES,
  type PermissionAdapter,
  type Subject,
  TRASHED,
  type Who,
  type World,
} from './cases.ts'
import { authOf, sharedWorld } from './shared.ts'

/**
 * Live events: every person keeps a stream open while every page of the world announces a change. Each stream must
 * carry exactly the pages its person may see.
 */
const received = new Map<Who, Set<string>>()

async function collect(world: World): Promise<void> {
  const controllers: AbortController[] = []
  const counts = new Map<Who, number>()
  const readers = Object.values(world.subjects).map(async (subject: Subject) => {
    const seen = new Set<string>()
    received.set(subject.who, seen)
    const controller = new AbortController()
    controllers.push(controller)
    const response = await fetch(`${world.app.url}/api/v1/events`, {
      headers: authOf(subject),
      signal: controller.signal,
    })
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel()
      return { who: subject.who, ready: Promise.resolve(), done: Promise.resolve() }
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let ready!: () => void
    const connected = new Promise<void>((resolve) => {
      ready = resolve
    })
    const done = (async () => {
      let buffer = ''
      for (;;) {
        const next = await reader.read().catch((error: unknown) => {
          // The test ends the stream by aborting it.
          if (controller.signal.aborted) return { done: true as const, value: undefined }
          throw error
        })
        if (next.done) break
        buffer += next.value
        if (buffer.includes(': connected')) ready()
        let end = buffer.indexOf('\n\n')
        while (end >= 0) {
          for (const line of buffer.slice(0, end).split('\n'))
            if (line.startsWith('data: ')) {
              const event = JSON.parse(line.slice(6)) as ClientEvent
              if ('pageId' in event) seen.add(event.pageId)
              counts.set(subject.who, (counts.get(subject.who) ?? 0) + 1)
            }
          buffer = buffer.slice(end + 2)
          end = buffer.indexOf('\n\n')
        }
      }
    })()
    return { who: subject.who, ready: connected, done }
  })
  const streams = await Promise.all(readers)
  await Promise.all(streams.map((stream) => stream.ready))

  for (const key of PAGES) {
    const page = await world.app.ctx.db
      .selectFrom('pages')
      .select(['space_id', 'parent_id'])
      .where('id', '=', world.pages[key])
      .executeTakeFirstOrThrow()
    await world.app.ctx.transaction(systemActor(), (tx) =>
      tx.emit('page.updated', {
        pageId: world.pages[key],
        spaceId: page.space_id,
        parentId: page.parent_id,
        fields: ['title'],
      }),
    )
  }
  await world.app.ctx.bus.idle()
  // The hub checks events in short batches; wait until nothing arrives any more.
  let last = -1
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 400))
    const total = [...counts.values()].reduce((sum, n) => sum + n, 0)
    if (total === last) break
    last = total
  }
  for (const controller of controllers) controller.abort()
  await Promise.all(streams.map((stream) => stream.done))
}

const setup = sharedWorld({ listen: true }, collect)

const trashedIds = (world: World) => new Set([...TRASHED].map((key) => world.pages[key]))

// Events about a page in the trash still reach those with a role on it, because the trash shows the page to them. The
// table expects nothing for trashed pages, so they are checked on their own below.
const events: PermissionAdapter = {
  canRead: async (subject, pageId) => received.get(subject.who)?.has(pageId) ?? false,
  listVisible: async (subject, world) => {
    const trashed = trashedIds(world)
    return [...(received.get(subject.who) ?? [])].filter((id) => !trashed.has(id))
  },
}
describePermissionCases('live events', events, setup, { skip: (c) => c.trashed })

describe('permission cases: live events about pages in the trash', () => {
  for (const c of CASES.filter((x) => x.trashed))
    it(`${c.who} ${c.page}: ${c.role ?? 'no access'}`, async () => {
      const world = await setup()
      expect(received.get(c.who)?.has(world.pages[c.page]) ?? false).toBe(c.role !== null)
    })
})
