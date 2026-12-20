import type { Page, Space, TopLevel, TreeNode } from '@twigpage/schema/api'
import { expect } from 'vitest'
import { createTestApp, type TestApp } from '../harness.ts'
import { fakeServices } from '../pages/fakes.ts'
import { buildWorld, describePermissionCases, type PermissionAdapter, type Subject } from './cases.ts'

/** Walks the tree of every space in the list, level by level, as the app does. */
async function treePages(subject: Subject): Promise<string[]> {
  const spaces = await subject.request<Space[]>('GET', '/spaces')
  if (spaces.status !== 200) return []
  const found: string[] = []
  // The sidebar asks for the top level of all spaces at once. It has to be the same as that of each space alone.
  const ids = spaces.body.map((space) => space.id)
  const together = ids.length
    ? await subject.request<TopLevel[]>('GET', `/tree?spaceIds=${ids.join(',')}`)
    : { status: 200, body: [] }
  if (together.status !== 200) throw new Error(`The top levels answered ${together.status}`)
  const topLevels = new Map(together.body.map((level) => [level.spaceId, level.pages]))
  for (const space of spaces.body) {
    const queue: (string | null)[] = [null]
    while (queue.length > 0) {
      const parent = queue.shift()!
      const reply = await subject.request<TreeNode[]>(
        'GET',
        `/spaces/${space.id}/tree${parent ? `?parentId=${parent}` : ''}`,
      )
      if (reply.status !== 200) throw new Error(`Tree of ${space.name} answered ${reply.status}`)
      if (parent === null) expect(topLevels.get(space.id)).toEqual(reply.body)
      for (const node of reply.body) {
        found.push(node.id)
        if (node.hasChildren) queue.push(node.id)
      }
    }
  }
  return found
}

export const httpAdapter: PermissionAdapter = {
  async canRead(subject, pageId) {
    const reply = await subject.request<Page>('GET', `/pages/${pageId}`)
    if (reply.status === 200) return reply.body.deletedAt === null
    if (reply.status !== 404 && reply.status !== 401) throw new Error(`Unexpected ${reply.status}`)
    return false
  },
  async canEdit(subject, pageId) {
    // Setting the same title changes nothing but needs the role `edit`.
    const page = await subject.request<Page>('GET', `/pages/${pageId}`)
    const reply = await subject.request('PATCH', `/pages/${pageId}`, {
      title: page.status === 200 ? page.body.title : 'x',
    })
    if (reply.status === 200) return true
    if (![401, 403, 404].includes(reply.status)) throw new Error(`Unexpected ${reply.status}`)
    return false
  },
  listVisible: treePages,
  async listTrash(subject) {
    const reply = await subject.request<{ id: string }[]>('GET', '/trash')
    return reply.status === 200 ? reply.body.map((item) => item.id) : []
  },
}

let app: TestApp
describePermissionCases(
  'HTTP API',
  httpAdapter,
  async () => {
    app = await createTestApp({ services: fakeServices().services })
    return buildWorld(app)
  },
  { close: () => app.close() },
)

let real: TestApp
describePermissionCases(
  'HTTP API with the real services',
  httpAdapter,
  async () => {
    real = await createTestApp()
    return buildWorld(real)
  },
  { close: () => real.close() },
)
