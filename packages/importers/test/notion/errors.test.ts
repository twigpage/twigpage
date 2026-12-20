import { describe, expect, test } from 'vitest'
import { ApiClient } from '../../src/notion/client.ts'
import { client, newTarget, normalise, run } from './helpers.ts'
import { buildWorkspace, IDS } from './workspace.ts'

describe('failures of the source', () => {
  test('rate limits, server errors and lost connections in the middle do not change the result', async () => {
    const reference = newTarget()
    await run(buildWorkspace(), reference)
    const api = buildWorkspace()
    api.rateLimitEvery = 7
    api.fail(/children/, 500, 3)
    api.fail(/\/query/, 503, 2)
    api.fail(/GET \/v1\/pages/, 0, 2, { network: true })
    api.fail(/\/files\//, 502, 2)
    const target = newTarget()
    await run(api, target)
    expect(normalise(target)).toEqual(normalise(reference))
    expect(api.log.filter((r) => r.status === 429).length).toBeGreaterThan(10)
    expect(api.failures.every((f) => f.times === 0)).toBe(true)
  })

  test('expired file links are fetched again, for blocks, covers and file properties', async () => {
    const api = buildWorkspace()
    for (const key of ['photo.png', 'cover.png', 'brief-0.pdf', 'guide-emoji.png']) api.expireOnce.add(key)
    const target = newTarget()
    const result = await run(api, target)
    expect(result.problems.find((p) => p.kind === 'file_failed')).toBeUndefined()
    expect(api.expireOnce.size).toBe(0)
    expect([...target.files.values()].map((f) => f.name)).toEqual(
      expect.arrayContaining(['photo.png', 'cover.png', 'brief.pdf', 'guide.png']),
    )
    // The image block was read again for a fresh link.
    const photoBlock = [...api.content.get(IDS.handbook)!].find(
      (b) => b.type === 'image' && JSON.stringify(b).includes('photo.png'),
    )!
    expect(api.requestsTo(new RegExp(`GET /v1/blocks/${photoBlock.id}$`))).toBe(1)
  })

  test('a file that cannot be downloaded becomes a visible placeholder and is reported', async () => {
    const api = buildWorkspace()
    api.files.delete('photo.png')
    const target = newTarget()
    const result = await run(api, target)
    const failed = result.problems.find((p) => p.kind === 'file_failed')!
    expect(failed.examples[0]!.text).toContain('photo.png')
    const handbook = target.bySource(IDS.handbook)!
    const placeholder = handbook.content.find(
      (b) => b.type === 'unknown' && String(b.props?.['text']).includes('photo.png'),
    )
    expect(placeholder?.props?.['kind']).toBe('image')
  })

  test('files above the size limit are left out and reported', async () => {
    const api = buildWorkspace()
    const target = newTarget()
    const result = await run(api, target, { client: client(api, { maxFileBytes: 1000 }) })
    expect(
      result.problems
        .find((p) => p.kind === 'file_too_large')
        ?.examples.map((e) => e.text)
        .join(),
    ).toContain('photo.png')
    expect([...target.files.values()].some((f) => f.name === 'photo.png')).toBe(false)
  })

  test('a lasting error on one page is reported, the run goes on, and the next run repairs the page', async () => {
    const reference = newTarget()
    await run(buildWorkspace(), reference)
    const api = buildWorkspace()
    api.fail(new RegExp(`GET /v1/blocks/${IDS.secrets}/children`), 500, 100)
    const target = newTarget()
    const first = await run(api, target, { client: client(api, { maxRetries: 2 }) })
    const failed = first.problems.find((p) => p.kind === 'item_failed')!
    expect(failed.count).toBe(1)
    expect(failed.examples[0]!.pageId).toBe(target.bySource(IDS.secrets)!.id)
    const requestsBefore = api.log.length
    api.failures.length = 0
    await run(api, target)
    expect(normalise(target)).toEqual(normalise(reference))
    // Work done before the failure was not repeated: far fewer requests than a whole run.
    const fresh = buildWorkspace()
    await run(fresh, newTarget())
    expect(api.log.length - requestsBefore).toBeLessThan(fresh.log.length)
  })

  test('a token without access ends the run with a clear error', async () => {
    const api = buildWorkspace()
    const target = newTarget()
    await expect(
      run(api, target, { client: new ApiClient({ token: 'expired', baseUrl: api.baseUrl, fetch: api.fetch }) }),
    ).rejects.toMatchObject({ status: 401 })
    expect(target.pages.size).toBe(0)
  })
})
