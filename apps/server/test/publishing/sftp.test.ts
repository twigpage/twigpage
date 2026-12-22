import { generateSshKeyPair } from '@twigpage/publisher'
import type { NotificationList, PublishRun, PublishSite, PublishTestResult } from '@twigpage/schema/api'
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type MemorySftpServer, startSftpServer } from '../../../../packages/publisher/test/sftp-server.ts'
import { sweep } from '../../src/publishing/triggers.ts'
import type { TestApp } from '../harness.ts'
import { type PublishTest, paragraph, publishTest, type Relay, relay } from './support.ts'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => Promise<boolean> | boolean, ms = 20_000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await sleep(25)
  }
}

describe('publishing over SFTP', () => {
  let t: PublishTest
  let server: MemorySftpServer
  let net: Relay
  const key = generateSshKeyPair('test')
  let rootId: string

  const sftpSite = (overrides: Record<string, unknown> = {}, path = '/srv/site') =>
    t.site(rootId, {
      name: `SFTP ${path}`,
      sshPrivateKey: key.privateKey,
      target: {
        kind: 'sftp',
        host: '127.0.0.1',
        port: net.port,
        username: 'publisher',
        path,
        hostKeyFingerprint: server.hostFingerprint,
      },
      ...overrides,
    })
  const runsOf = (site: PublishSite) => t.runs(site.id)
  const filesBelow = (path: string) => [...server.files.keys()].filter((file) => file.startsWith(`${path}/`))

  beforeAll(async () => {
    // Retries wait 0.5 s and 1.5 s: long enough to bring the target back in between.
    t = await publishTest({ config: { PUBLISH_RETRY_SECONDS: '0.5', OUTBOUND_ALLOW: '127.0.0.1' } })
    server = await startSftpServer({ authorizedKey: key.publicKey, posixRename: true, root: '/srv' })
    net = await relay(server.port)
    const root = await t.page('Handbook', null, [paragraph('Welcome.')])
    rootId = root.id
    for (let i = 1; i <= 12; i++) await t.page(`Chapter ${i}`, rootId, [paragraph(`Text of chapter ${i}.`)])
  })
  afterAll(async () => {
    await net.close()
    await server.close()
    await t.close()
  })

  it('uploads the site, and the key it was given is never shown', async () => {
    const site = await sftpSite()
    expect(JSON.stringify(site)).not.toContain('PRIVATE KEY')
    expect(site.sshPublicKey).toBe(`${key.publicKey.trim().split(' ').slice(0, 2).join(' ')} twigpage-publisher`)
    await t.publish()
    const [run] = await runsOf(site)
    expect(run).toMatchObject({ status: 'succeeded', pages: 13 })
    expect(server.files.get('/srv/site/index.html')?.toString()).toContain('Welcome.')
    expect(server.files.has('/srv/site/.twigpage-manifest.json')).toBe(true)
    // Every file went through a temporary name and was then moved over the real one.
    expect(server.log.some((line) => line.startsWith('POSIX_RENAME /srv/site/index.html'))).toBe(true)
    const test = await t.admin.ok<PublishTestResult>('POST', `/publish/sites/${site.id}/test`)
    expect(test).toEqual({ ok: true, hostKeyFingerprint: server.hostFingerprint, error: null })
    await t.admin.ok('DELETE', `/publish/sites/${site.id}?removeFiles=true`)
    expect(filesBelow('/srv/site')).toEqual([])
    // Nor do empty folders stay behind.
    expect([...server.folders].filter((folder) => folder.startsWith('/srv/site/'))).toEqual([])
  })

  it('waits with the first run of a site whose key it made until somebody chooses Publish now', async () => {
    const site = await sftpSite({ name: 'Waiting', sshPrivateKey: undefined }, '/srv/waiting')
    expect(site.sshPublicKey).toMatch(/^ssh-ed25519 .* twigpage-site-/)
    expect(site.lastRun).toBeNull()
    // Neither the creation nor the sweep starts a run that could only fail: the server does not know the key yet.
    await t.publish()
    await sweep(t.app.ctx)
    await t.publish()
    expect(await runsOf(site)).toEqual([])
    expect(filesBelow('/srv/waiting')).toEqual([])
    const notices = await t.admin.ok<NotificationList>('GET', '/notifications')
    expect(
      notices.items.filter((item) => item.kind === 'publish_failed' && item.excerpt.startsWith('Waiting')),
    ).toEqual([])

    // Once the key is on the server, Publish now puts everything there.
    server.authorize(site.sshPublicKey!)
    try {
      await t.admin.ok('POST', `/publish/sites/${site.id}/run`)
      await t.publish()
      const [run] = await runsOf(site)
      expect(run).toMatchObject({ status: 'succeeded', pages: 13 })
      expect(filesBelow('/srv/waiting').filter((file) => file.endsWith('.html'))).toHaveLength(14)
      expect((await t.admin.ok<PublishSite>('GET', `/publish/sites/${site.id}`)).lastRun).toMatchObject({
        id: run!.id,
        status: 'succeeded',
      })
      // From then on a change goes out by itself.
      await t.admin.ok('POST', `/pages/${rootId}/edits`, {
        operations: [{ op: 'append', blocks: [paragraph('The wait is over.')] }],
      })
      await t.publish()
      expect(await runsOf(site)).toHaveLength(2)
      expect(server.files.get('/srv/waiting/index.html')?.toString()).toContain('The wait is over.')
      await t.admin.ok('DELETE', `/publish/sites/${site.id}?removeFiles=true`)
    } finally {
      server.authorize(key.publicKey)
    }
  })

  it('reads the host key of a server for comparison', async () => {
    const shown = await t.admin.ok('POST', '/publish/host-key', { host: '127.0.0.1', port: net.port })
    expect(shown).toEqual({ fingerprint: server.hostFingerprint, keyType: 'ssh-ed25519' })
    const user = await t.app.user('Not an admin')
    expect((await user.request('POST', '/publish/host-key', { host: '127.0.0.1', port: net.port })).status).toBe(403)
  })

  it('refuses a server with another host key before anything is sent', async () => {
    const other = generateSshKeyPair('other')
    const logBefore = server.log.length
    const wrong = await sftpSite({}, '/srv/wrong')
    await t.admin.ok('PATCH', `/publish/sites/${wrong.id}`, {
      target: { ...wrong.target, hostKeyFingerprint: other.fingerprint },
    })
    await t.publish()
    const [run] = await runsOf(wrong)
    expect(run!.status).toBe('failed')
    expect(run!.error).toMatch(/host key/)
    expect(run!.error).toContain(server.hostFingerprint)
    expect(server.log.length).toBe(logBefore)
    expect(filesBelow('/srv/wrong')).toEqual([])
    const test = await t.admin.ok<PublishTestResult>('POST', `/publish/sites/${wrong.id}/test`)
    expect(test.ok).toBe(false)
    expect(test.hostKeyFingerprint).toBe(server.hostFingerprint)
    await t.admin.ok('DELETE', `/publish/sites/${wrong.id}`)
  })

  it('explains a refused sign-in', async () => {
    const site = await sftpSite({ sshPrivateKey: generateSshKeyPair('stranger').privateKey }, '/srv/stranger')
    await t.publish()
    const [run] = await runsOf(site)
    expect(run!.error).toMatch(/refused the sign-in/)
    await t.admin.ok('DELETE', `/publish/sites/${site.id}`)
  })

  it('tries an unreachable target again with growing pauses, then reports it', async () => {
    net.offline()
    const site = await sftpSite({}, '/srv/retry')
    const done = t.publish()
    // The first attempt fails at once; the second one comes 0.5 s later and finds the server back.
    await sleep(200)
    net.online()
    await done
    const [run] = await runsOf(site)
    expect(run).toMatchObject({ status: 'succeeded' })
    expect(server.files.get('/srv/retry/index.html')?.toString()).toContain('Welcome.')

    net.offline()
    await t.admin.ok('POST', `/publish/sites/${site.id}/run`)
    const started = Date.now()
    await t.publish()
    // Three attempts: at once, after 0.5 s and after 1.5 s more.
    expect(Date.now() - started).toBeGreaterThan(1900)
    const [failed] = await runsOf(site)
    expect(failed).toMatchObject({ status: 'failed' })
    expect(failed!.error).toMatch(/cannot be reached/)
    net.online()
    await t.admin.ok('DELETE', `/publish/sites/${site.id}`)
  })

  it('moves a site away from a server that is off, and removes its files there later with the old key', async () => {
    const site = await sftpSite({}, '/srv/old')
    await t.publish()
    const url = `/publish/sites/${site.id}`
    net.offline()
    await t.admin.ok('PATCH', url, { target: { kind: 'folder', path: 'from-sftp' } })
    await t.admin.ok('POST', `${url}/key`)
    await t.publish()
    const [run] = await runsOf(site)
    expect(run).toMatchObject({ status: 'succeeded', pages: 13 })
    expect(run!.warnings.join()).toMatch(/still online at publisher@127\.0\.0\.1:\d+:\/srv\/old.*cannot be reached/)
    const { oldTargets } = await t.admin.ok<PublishSite>('GET', url)
    expect(oldTargets).toMatchObject([{ target: site.target, error: expect.stringContaining('cannot be reached') }])
    const refused = await t.admin.request('DELETE', `${url}?removeFiles=true`)
    expect(refused.status).toBe(400)
    expect(refused.body.error.message).toContain('/srv/old')
    expect(filesBelow('/srv/old')).toContain('/srv/old/index.html')

    net.online()
    await sql`update publish_old_targets set tried_at = now() - interval '2 hours'`.execute(t.app.ctx.db)
    await sweep(t.app.ctx)
    await t.publish()
    expect(filesBelow('/srv/old')).toEqual([])
    expect((await t.admin.ok<PublishSite>('GET', url)).oldTargets).toEqual([])
    await t.admin.ok('DELETE', `${url}?removeFiles=true`)
  })

  it('repeats a run that was cut off by a crash in the middle of an upload', async () => {
    const site = await sftpSite({}, '/srv/crash')
    // The first application dies while it uploads: its connections stall, and its database session ends.
    // The relay stalls by itself: a fast machine finishes the upload between two looks from here.
    let cut = false
    net.stallWhen(() => {
      cut = filesBelow('/srv/crash').length >= 8
      return cut
    })
    const first = t.publish().catch(() => {})
    await until(() => cut, 20_000, 'a part of the upload')
    const admin = new pg.Client({ connectionString: t.app.config.DATABASE_URL })
    await admin.connect()
    // Only this site's lock in this test's database: other test files run next to this one on the same server.
    await admin.query(
      `select pg_terminate_backend(pid) from pg_locks
        where locktype = 'advisory' and classid = 7318240
          and objid = ((hashtext($1)::bigint + 4294967296) % 4294967296)::text::oid
          and database = (select oid from pg_database where datname = current_database())`,
      [site.id],
    )
    await admin.end()
    const stuck = await t.app.ctx.db
      .selectFrom('publish_runs')
      .select('status')
      .where('site_id', '=', site.id)
      .execute()
    expect(stuck.map((run) => run.status)).toEqual(['running'])
    const partial = filesBelow('/srv/crash').length

    // A new process on the same database finds the run left as running and repeats it.
    const second: TestApp = await t.app.restart()
    await second.ctx.jobs.enqueue('publish.sweep', {})
    for (let i = 0; i < 3; i++) await second.settle()
    const runs = await second.ctx.db
      .selectFrom('publish_runs')
      .selectAll()
      .where('site_id', '=', site.id)
      .orderBy('created_at')
      .execute()
    expect(runs.map((run) => run.status)).toEqual(['failed', 'succeeded'])
    expect(runs[0]!.error).toMatch(/interrupted/)
    expect(runs[1]!.warnings).toContain('Repeats a run that was interrupted.')
    expect(filesBelow('/srv/crash').length).toBeGreaterThan(partial)
    expect(server.files.get('/srv/crash/chapter-12.html')?.toString()).toContain('Text of chapter 12.')
    // No temporary files are left behind.
    expect(filesBelow('/srv/crash').filter((file) => file.endsWith('.tp-upload'))).toEqual([])
    // The first process wakes up to a lost lock and writes nothing more.
    const before = new Map(server.files)
    net.offline()
    await first
    expect(new Map(server.files)).toEqual(before)
    net.online()
  }, 120_000)

  it('never runs a site twice at once while people keep editing', async () => {
    const site = await sftpSite({}, '/srv/busy')
    await t.publish()
    const pageId = (await t.page('Diary', rootId, [paragraph('Day 0')])).id
    let edits = 0
    const editing = (async () => {
      for (; edits < 12; edits++) {
        await t.admin.ok('POST', `/pages/${pageId}/edits`, {
          operations: [{ op: 'append', blocks: [paragraph(`Day ${edits + 1}`)] }],
        })
        await sleep(30)
      }
    })()
    const publishing = (async () => {
      while (edits < 12) await Promise.all([t.app.settle(), t.app.settle()])
    })()
    await Promise.all([editing, publishing])
    await until(
      async () => {
        await t.app.settle()
        const row = await t.app.ctx.db
          .selectFrom('publish_sites')
          .select(['wanted', 'published'])
          .where('id', '=', site.id)
          .executeTakeFirstOrThrow()
        return row.published >= row.wanted
      },
      30_000,
      'the last change to be published',
    )
    expect(server.files.get('/srv/busy/diary.html')?.toString()).toContain('Day 12')
    const runs: PublishRun[] = await runsOf(site)
    expect(runs.every((run) => run.status === 'succeeded')).toBe(true)
    const spans = runs
      .map((run) => [Date.parse(run.startedAt!), Date.parse(run.finishedAt!)] as const)
      .sort((a, b) => a[0] - b[0])
    for (let i = 1; i < spans.length; i++) expect(spans[i]![0]).toBeGreaterThanOrEqual(spans[i - 1]![1])
  }, 120_000)
})
