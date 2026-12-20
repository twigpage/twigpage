import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPage, paragraphs, setup } from '../../apps/server/test/docs/helpers.ts'
import { createTestApp, type TestApp } from '../../apps/server/test/harness.ts'

/** Version content must not outlive access in a browser cache. */

describe('chaos: version downloads', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp()
  })
  afterAll(() => app.close())

  it('lets browsers revalidate version bytes every time, and checks access before answering 304', async () => {
    const { owner, space, grant } = await setup(app)
    const reader = await app.user('Reader')
    await grant(reader, 'view')
    const pageId = await createPage(app, space, { blocks: paragraphs('versioned') })
    const version = await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'v' })
    const get = (cookie: string, etag?: string) =>
      app.http.inject({
        method: 'GET',
        url: `/api/v1/versions/${version.id}/ydoc`,
        headers: { cookie, ...(etag ? { 'if-none-match': etag } : {}) },
      })
    const first = await get(reader.cookie)
    expect(first.statusCode).toBe(200)
    expect(first.headers['cache-control']).toBe('private, no-cache')
    const etag = first.headers.etag as string
    expect(etag).toBeTruthy()
    expect((await get(reader.cookie, etag)).statusCode).toBe(304)
    await app.ctx.db.deleteFrom('grants').where('subject_id', '=', reader.id).execute()
    // Without access, a cached copy is not confirmed either.
    expect((await get(reader.cookie, etag)).statusCode).toBe(404)
  })
})
