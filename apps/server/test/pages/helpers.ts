import type { Page, Role, TreeNode } from '@twigpage/schema/api'
import { createTestApp, type TestApp, type TestOptions, type TestUser } from '../harness.ts'
import { type Fakes, fakeServices } from './fakes.ts'

export interface TreeTest {
  app: TestApp
  fakes: Fakes
  owner: TestUser
  spaceId: string
  /** Creates a page as `owner` (or `as`) and returns it. */
  page(
    title: string,
    parentId?: string | null,
    options?: { as?: TestUser; spaceId?: string; markdown?: string },
  ): Promise<Page>
  /** Titles of one tree level as `user` sees it. */
  level(user: TestUser, parentId?: string | null, spaceId?: string): Promise<string[]>
  close(): Promise<void>
}

/**
 * A test application and one space where `owner` has full access. With `real`, the services of the other modules are
 * the real ones; otherwise small fakes that record their calls.
 */
export async function treeTest(options: TestOptions & { real?: boolean } = {}): Promise<TreeTest> {
  const { real = false, ...rest } = options
  const fakes = fakeServices()
  const app = await createTestApp(real ? rest : { ...rest, services: { ...fakes.services, ...rest.services } })
  const owner = await app.user('Owner')
  const spaceId = await app.space({ [owner.id]: 'full' })
  return {
    app,
    fakes,
    owner,
    spaceId,
    page(title, parentId = null, { as = owner, spaceId: space = spaceId, markdown } = {}) {
      return as.ok<Page>('POST', '/pages', {
        spaceId: space,
        parentId,
        title,
        ...(markdown !== undefined ? { markdown } : {}),
      })
    },
    async level(user, parentId = null, space = spaceId) {
      const query = parentId ? `?parentId=${parentId}` : ''
      const nodes = await user.ok<TreeNode[]>('GET', `/spaces/${space}/tree${query}`)
      return nodes.map((node) => node.title)
    },
    close: () => app.close(),
  }
}

/** Entries for the grants of a space or page. */
export const full = (id: string) => role(id, 'full')
export const role = (id: string, r: Role) => ({ subject: { kind: 'user' as const, id }, role: r })
