import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sha256 } from '../src/site/files.ts'
import type { SiteFile } from '../src/types.ts'
import { generateSshKeyPair, publicKeyFingerprint, publicKeyOf } from '../src/upload/keys.ts'
import { localTarget } from '../src/upload/local.ts'
import { planUpload } from '../src/upload/plan.ts'
import { sftpTarget } from '../src/upload/sftp.ts'
import type { UploadTarget } from '../src/upload/target.ts'
import { MANIFEST_PATH, temporaryPath, upload } from '../src/upload/upload.ts'
import { startSftpServer } from './sftp-server.ts'

const file = (path: string, content: string, kind: SiteFile['kind']): SiteFile => {
  const bytes = new TextEncoder().encode(content)
  return { path, content: bytes, sha256: sha256(bytes), kind }
}

const site = (version: string): SiteFile[] => [
  file('index.html', `<p>home ${version}</p>`, 'page'),
  file('guide/setup.html', '<p>setup</p>', 'page'),
  file(`assets/site.${version}.css`, `body{} /* ${version} */`, 'asset'),
  file('media/a.png', 'png', 'asset'),
  file('sitemap.xml', `<urlset>${version}</urlset>`, 'meta'),
]

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step()
})

async function tempFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tp-publisher-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort()
}

/** Records the order of operations, and can fail after a number of writes to simulate a broken connection. */
function recording(target: UploadTarget, failAfterWrites = Number.POSITIVE_INFINITY) {
  const events: string[] = []
  let writes = 0
  const wrapped: UploadTarget = {
    read: (path) => target.read(path),
    async write(path, content) {
      if (path !== temporaryPath(MANIFEST_PATH) && ++writes > failAfterWrites) throw new Error('connection lost')
      events.push(`write ${path}`)
      await target.write(path, content)
    },
    async rename(from, to) {
      events.push(`rename ${to}`)
      await target.rename(from, to)
    },
    async remove(path) {
      events.push(`remove ${path}`)
      await target.remove(path)
    },
    close: () => target.close(),
  }
  return { target: wrapped, events }
}

describe('planUpload', () => {
  it('sends changed files in order and deletes pages before assets', () => {
    const remote = Object.fromEntries(site('1').map((f) => [f.path, f.sha256]))
    remote['old.html'] = 'x'
    remote['media/old.png'] = 'y'
    remote['pagefind/old.pf'] = 'z'
    const plan = planUpload(site('2'), remote)
    expect(plan.uploads.map((f) => f.path)).toEqual(['assets/site.2.css', 'index.html', 'sitemap.xml'])
    expect(plan.deletions).toEqual(['old.html', 'pagefind/old.pf', 'assets/site.1.css', 'media/old.png'])
    expect(plan.unchanged).toBe(2)
    expect(planUpload(site('1'), null).uploads).toHaveLength(5)
  })
})

describe('upload to a folder', () => {
  it('uploads, renames from temporary names, and only sends differences', async () => {
    const dir = await tempFolder()
    const first = recording(localTarget(dir))
    const result = await upload(first.target, site('1'), null, { concurrency: 2 })
    expect(result).toMatchObject({ uploaded: 5, deleted: 0, unchanged: 0 })
    expect(await listFiles(dir)).toEqual(
      [MANIFEST_PATH, 'assets/site.1.css', 'guide/setup.html', 'index.html', 'media/a.png', 'sitemap.xml'].sort(),
    )
    const content = first.events.filter((e) => !e.includes(MANIFEST_PATH))
    // Every file goes to its temporary name first, then replaces the real one.
    expect(content.filter((e) => e.startsWith('write')).every((e) => e.endsWith('.tp-upload'))).toBe(true)
    const renames = content.filter((e) => e.startsWith('rename')).map((e) => e.slice(7))
    // Within a kind, transfers run in parallel; kinds never mix.
    expect([renames.slice(0, 2).sort(), renames.slice(2, 4).sort(), renames.slice(4)]).toEqual([
      ['assets/site.1.css', 'media/a.png'],
      ['guide/setup.html', 'index.html'],
      ['sitemap.xml'],
    ])

    const second = recording(localTarget(dir))
    const again = await upload(second.target, site('2'), null)
    expect(again).toMatchObject({ uploaded: 3, deleted: 1, unchanged: 2 })
    const order = second.events.filter((e) => !e.includes(MANIFEST_PATH) && !e.startsWith('write'))
    expect(order).toEqual([
      'rename assets/site.2.css',
      'rename index.html',
      'rename sitemap.xml',
      'remove assets/site.1.css',
    ])
    expect(await readFile(join(dir, 'index.html'), 'utf8')).toBe('<p>home 2</p>')
    const manifest = JSON.parse(await readFile(join(dir, MANIFEST_PATH), 'utf8'))
    expect(manifest.files).toEqual(again.manifest)
    expect(manifest.pending).toEqual([])
  })

  it('removes the folders that removed files left empty, and no others', async () => {
    const dir = await tempFolder()
    const deep = [
      ...site('1'),
      file('guide/advanced/tuning/cache.html', '<p>cache</p>', 'page'),
      file('guide/advanced/intro.html', '<p>intro</p>', 'page'),
      file('pagefind/fragment/a.pf', 'a', 'meta'),
    ]
    await upload(localTarget(dir), deep, null)
    // Somebody else's file in a folder of the site: the folder is not ours alone.
    await mkdir(join(dir, 'pagefind/fragment'), { recursive: true })
    await writeFile(join(dir, 'pagefind/fragment/kept-by-hand.txt'), 'x')
    const folders = async () =>
      (await readdir(dir, { recursive: true, withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => relative(dir, join(e.parentPath, e.name)))
        .sort()
    expect(await folders()).toEqual(
      ['assets', 'guide', 'guide/advanced', 'guide/advanced/tuning', 'media', 'pagefind', 'pagefind/fragment'].sort(),
    )

    await upload(localTarget(dir), site('1'), null)
    // `guide` still has a page; `pagefind/fragment` still has the file put there by hand.
    expect(await folders()).toEqual(['assets', 'guide', 'media', 'pagefind', 'pagefind/fragment'].sort())

    // A site that is taken away leaves only what was never its own.
    const gone = await upload(localTarget(dir), [], null)
    expect(gone.deleted).toBe(5)
    expect(await folders()).toEqual(['pagefind', 'pagefind/fragment'])
    expect(await listFiles(dir)).toEqual([MANIFEST_PATH, 'pagefind/fragment/kept-by-hand.txt'].sort())
  })

  it('finishes a broken-off run with the next one', async () => {
    const dir = await tempFolder()
    await upload(localTarget(dir), site('1'), null)
    const broken = recording(localTarget(dir), 2)
    await expect(upload(broken.target, site('2'), null, { batchSize: 1, concurrency: 1 })).rejects.toThrow(
      'connection lost',
    )
    // The first changed file made it; the step that broke is marked as pending.
    const manifest = JSON.parse(await readFile(join(dir, MANIFEST_PATH), 'utf8'))
    expect(manifest.pending).toHaveLength(1)

    const progress: number[] = []
    const resumed = recording(localTarget(dir))
    const result = await upload(resumed.target, site('2'), null, {
      onProgress: (p) => progress.push(p.uploaded + p.deleted),
    })
    expect(resumed.events.some((e) => e === 'rename assets/site.2.css')).toBe(false)
    expect(result.deleted).toBe(1)
    expect(progress.at(-1)).toBe(result.uploaded + result.deleted)
    expect((await listFiles(dir)).some((f) => f.endsWith('.tp-upload'))).toBe(false)
    expect(await readFile(join(dir, 'sitemap.xml'), 'utf8')).toBe('<urlset>2</urlset>')
  })

  it('removes files of a broken-off run that the site no longer has', async () => {
    const dir = await tempFolder()
    await upload(localTarget(dir), site('1'), null)
    const extra = [...site('1'), file('draft.html', 'draft', 'page')]
    await expect(upload(recording(localTarget(dir), 0).target, extra, null)).rejects.toThrow('connection lost')
    await writeFile(join(dir, 'draft.html'), 'half')
    await writeFile(join(dir, temporaryPath('draft.html')), 'half')
    const result = await upload(localTarget(dir), site('1'), null)
    expect(result.deleted).toBe(1)
    expect(await listFiles(dir)).not.toContain('draft.html')
    expect(await listFiles(dir)).not.toContain(temporaryPath('draft.html'))
  })

  it('sends everything again on request and still removes what is gone', async () => {
    const dir = await tempFolder()
    const codec = { encode: (json: string) => `x${json}`, decode: (content: string) => content.slice(1) }
    const all = site('1')
    await upload(localTarget(dir), [...all, file('old.html', 'x', 'page')], null, { codec })
    expect((await readFile(join(dir, MANIFEST_PATH), 'utf8')).startsWith('x{')).toBe(true)
    expect(await upload(localTarget(dir), all, null, { codec, full: true })).toMatchObject({
      uploaded: all.length,
      deleted: 1,
      unchanged: 0,
    })
    expect(await upload(localTarget(dir), all, null, { codec })).toMatchObject({ uploaded: 0, deleted: 0 })
  })

  it('refuses paths outside the folder and a damaged manifest', async () => {
    const dir = await tempFolder()
    await expect(upload(localTarget(dir), [file('../escape.html', 'x', 'page')], null)).rejects.toThrow('unsafe path')
    await expect(upload(localTarget(dir), [file('/etc/x.html', 'x', 'page')], null)).rejects.toThrow('unsafe path')
    await writeFile(join(dir, MANIFEST_PATH), '{not json')
    await expect(upload(localTarget(dir), site('1'), null)).rejects.toThrow('damaged')
  })
})

describe('ssh keys', () => {
  it('creates ed25519 keys in OpenSSH format', () => {
    const pair = generateSshKeyPair('site@example.com')
    expect(pair.privateKey).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----/)
    expect(pair.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ site@example\.com$/)
    expect(pair.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)
    expect(publicKeyFingerprint(publicKeyOf(pair.privateKey))).toBe(pair.fingerprint)
  })
})

describe('upload over SFTP', () => {
  const client = generateSshKeyPair()

  for (const posixRename of [true, false]) {
    it(`uploads and replaces files (${posixRename ? 'posix-rename' : 'plain rename'})`, async () => {
      const server = await startSftpServer({ authorizedKey: client.publicKey, posixRename })
      cleanup.push(() => server.close())
      const connect = () =>
        sftpTarget({
          host: '127.0.0.1',
          port: server.port,
          username: 'publisher',
          privateKey: client.privateKey,
          hostKeyFingerprint: server.hostFingerprint,
          path: '/srv/site',
        })
      server.folders.add('/srv/site')
      const first = await connect()
      await upload(first, site('1'), null, { concurrency: 3 })
      await first.close()
      const second = await connect()
      const result = await upload(second, site('2'), null)
      await second.close()
      expect(result).toMatchObject({ uploaded: 3, deleted: 1 })
      expect(server.files.get('/srv/site/index.html')?.toString()).toBe('<p>home 2</p>')
      expect(server.files.has('/srv/site/assets/site.1.css')).toBe(false)
      expect([...server.files.keys()].some((name) => name.endsWith('.tp-upload'))).toBe(false)
      expect(server.log.some((line) => line.startsWith('POSIX_RENAME'))).toBe(posixRename)
      expect(server.log.some((line) => line.startsWith('RENAME'))).toBe(!posixRename)

      // Taking the site away removes its folders too, and the same connection can fill them again afterwards.
      const third = await connect()
      await upload(third, [], null)
      expect([...server.files.keys()].filter((name) => !name.endsWith('manifest.json'))).toEqual([])
      expect([...server.folders].filter((folder) => folder.startsWith('/srv/site/'))).toEqual([])
      expect(server.folders.has('/srv/site')).toBe(true)
      await upload(third, site('3'), null)
      await third.close()
      expect(server.files.get('/srv/site/guide/setup.html')?.toString()).toBe('<p>setup</p>')
      expect(server.folders.has('/srv/site/guide')).toBe(true)
    })
  }

  it('refuses a server with another host key', async () => {
    const server = await startSftpServer({ authorizedKey: client.publicKey, posixRename: true })
    cleanup.push(() => server.close())
    const wrong = generateSshKeyPair().fingerprint
    await expect(
      sftpTarget({
        host: '127.0.0.1',
        port: server.port,
        username: 'u',
        privateKey: client.privateKey,
        hostKeyFingerprint: wrong,
        path: '/srv',
      }),
    ).rejects.toThrow(`shows the host key ${server.hostFingerprint}`)
  })

  it('fails when the key is not accepted', async () => {
    const server = await startSftpServer({ authorizedKey: client.publicKey, posixRename: true })
    cleanup.push(() => server.close())
    await expect(
      sftpTarget({
        host: '127.0.0.1',
        port: server.port,
        username: 'u',
        privateKey: generateSshKeyPair().privateKey,
        hostKeyFingerprint: server.hostFingerprint,
        path: '/srv',
      }),
    ).rejects.toThrow(/authentication/i)
  })

  it('gives up on a server that does not answer', async () => {
    const sockets = new Set<import('node:net').Socket>()
    const silent = createServer((socket) => sockets.add(socket))
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    cleanup.push(async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => silent.close(() => resolve()))
    })
    const port = (silent.address() as { port: number }).port
    await expect(
      sftpTarget({
        host: '127.0.0.1',
        port,
        username: 'u',
        privateKey: client.privateKey,
        hostKeyFingerprint: client.fingerprint,
        path: '/srv',
        connectTimeoutMs: 500,
      }),
    ).rejects.toThrow(/timed out/i)
  })
})
