import { randomBytes } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type PublishTest, paragraph, publishTest } from './support.ts'

/** Albums below the start page, each with its images. */
const ALBUMS = 500
const IMAGES_PER_PAGE = 2
/** 256 × 256 pixels of noise: about 200 KB that no compression shrinks. */
const SIDE = 256

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0)
  return Buffer.concat([head, data, crc])
}

/** A valid PNG that differs from every other one, so that each image is its own stored file. */
function noisePng(): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(SIDE, 0)
  header.writeUInt32BE(SIDE, 4)
  header.set([8, 2, 0, 0, 0], 8)
  const raw = randomBytes((SIDE * 3 + 1) * SIDE)
  for (let y = 0; y < SIDE; y++) raw[y * (SIDE * 3 + 1)] = 0
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 0 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** Highest memory of the process while `task` runs, above what it used before: resident, and in buffers. */
async function peakMemory(task: () => Promise<void>): Promise<{ rss: number; buffers: number }> {
  const before = process.memoryUsage()
  const peak = { rss: before.rss, buffers: before.arrayBuffers }
  const sample = () => {
    const now = process.memoryUsage()
    peak.rss = Math.max(peak.rss, now.rss)
    peak.buffers = Math.max(peak.buffers, now.arrayBuffers)
  }
  const timer = setInterval(sample, 10)
  try {
    await task()
  } finally {
    clearInterval(timer)
    sample()
  }
  return { rss: peak.rss - before.rss, buffers: peak.buffers - before.arrayBuffers }
}

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024)

/**
 * A site with many images must not hold them all in memory: their checksums are known, so the build names them
 * without reading them, and an upload reads only the files it sends, a few at a time.
 */
describe('memory of a run with many images', () => {
  let t: PublishTest
  let siteId: string
  let total = 0

  beforeAll(async () => {
    t = await publishTest()
    const root = await t.page('Gallery', null, [paragraph('Pictures.')])
    for (let i = 0; i < ALBUMS; i++) {
      const page = await t.page(`Album ${i}`, root.id, [paragraph(`Album ${i}.`)])
      const blocks = []
      for (let k = 0; k < IMAGES_PER_PAGE; k++) {
        const body = noisePng()
        total += body.length
        const image = await t.app.ctx.files.store(t.admin.actor, {
          pageId: page.id,
          name: `photo-${i}-${k}.png`,
          mime: 'image/png',
          body,
        })
        blocks.push({ type: 'image', props: { url: image.ref } })
      }
      await t.admin.ok('POST', `/pages/${page.id}/edits`, { operations: [{ op: 'append', blocks }] })
    }
    siteId = (await t.site(root.id)).id
  }, 900_000)
  afterAll(() => t.close())

  it('stays far below the size of the images', async () => {
    const started = performance.now()
    const peak = await peakMemory(() => t.publish())
    const [run] = await t.runs(siteId)
    expect(run).toMatchObject({ status: 'succeeded', pages: ALBUMS + 1 })
    expect(run!.uploaded).toBeGreaterThan(ALBUMS * IMAGES_PER_PAGE)
    console.log(
      `${ALBUMS + 1} pages with ${ALBUMS * IMAGES_PER_PAGE} images (${mb(total)} MB): ` +
        `peak memory of the first run +${mb(peak.rss)} MB resident, +${mb(peak.buffers)} MB in buffers, ${Math.round(performance.now() - started)} ms`,
    )
    // Before contents were loaded only for uploads: +203 MB in buffers and +764 MB resident for the same site; now
    // 37 to 77 MB and 312 to 422 MB, depending on when garbage is collected.
    expect(peak.buffers).toBeLessThan(total / 2)
    expect(peak.rss).toBeLessThan(total * 3)
  }, 900_000)
})
