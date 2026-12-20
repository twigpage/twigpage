import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { FileInfo } from '@twigpage/publisher'
import { systemActor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { publishedReader } from '../permissions/index.ts'

/**
 * Copies of published files on the local disk, named by their checksum. A run reads each file from storage only once;
 * later runs, and other sites with the same file, use the copy. Unused copies are removed after a while.
 */
export class FileCache {
  readonly #folder: string
  readonly #loading = new Map<string, Promise<string>>()

  constructor(folder: string) {
    this.#folder = folder || join(tmpdir(), 'twigpage-publish-cache')
  }

  #path(sha256: string): string {
    return join(this.#folder, sha256.slice(0, 2), sha256)
  }

  /** Path of the copy, loading it from `open` when it is missing. The content is checked against the checksum. */
  async get(sha256: string, open: () => Promise<Readable>): Promise<string> {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('A stored file has no valid checksum.')
    const path = this.#path(sha256)
    try {
      await stat(path)
      // Marks the copy as used, for the clean-up.
      const now = new Date()
      await utimes(path, now, now).catch(() => {})
      return path
    } catch {
      // Not cached yet.
    }
    let loading = this.#loading.get(sha256)
    if (!loading) {
      loading = this.#load(path, sha256, open).finally(() => this.#loading.delete(sha256))
      this.#loading.set(sha256, loading)
    }
    return loading
  }

  async #load(path: string, sha256: string, open: () => Promise<Readable>): Promise<string> {
    const folder = join(path, '..')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const temporary = join(folder, `.${sha256}.${randomBytes(6).toString('hex')}`)
    const hash = createHash('sha256')
    try {
      const source = await open()
      source.on('data', (chunk: Buffer) => hash.update(chunk))
      await pipeline(source, createWriteStream(temporary, { mode: 0o600 }))
      const actual = hash.digest('hex')
      if (actual !== sha256) throw new Error(`A stored file does not match its checksum (${sha256.slice(0, 12)}…).`)
      await rename(temporary, path)
      return path
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }

  /** Removes copies that no run used for `days` days. */
  async cleanUp(days: number): Promise<number> {
    const limit = Date.now() - days * 86_400_000
    let removed = 0
    let folders: string[]
    try {
      folders = await readdir(this.#folder)
    } catch {
      return 0
    }
    for (const folder of folders) {
      for (const name of await readdir(join(this.#folder, folder)).catch(() => [] as string[])) {
        const path = join(this.#folder, folder, name)
        const info = await stat(path).catch(() => null)
        if (info && info.mtimeMs < limit) {
          await rm(path, { force: true })
          removed++
        }
      }
    }
    return removed
  }
}

/** The site's view of stored files: what they are without reading them, and a local copy only when one is needed. */
export interface FileProvider {
  info(fileId: string): Promise<FileInfo | null>
  /** Path of the local copy; downloads it into the cache if it is not there. */
  path(fileId: string): Promise<string>
}

/**
 * Answers the publisher's requests for files. Only files that belong to a published page are handed out, plus the
 * logo and icon an administrator chose for the site. Contents are fetched only for files that are uploaded.
 */
export function fileProvider(
  ctx: AppContext,
  cache: FileCache,
  accessRoot: string,
  pageIds: ReadonlySet<string>,
  siteFiles: readonly (string | null)[],
): FileProvider {
  const reader = publishedReader(accessRoot, pageIds)
  const chosen = new Set(siteFiles.filter((id): id is string => !!id))
  // The files module decides, with the reader of the site, whether the file may be read.
  const open = async (fileId: string) => {
    if (!/^[0-9a-f-]{36}$/.test(fileId)) return null
    const opened = await ctx.files
      .open(chosen.has(fileId) ? systemActor('Publishing') : reader, fileId)
      .catch((error) => {
        if ((error as { code?: string }).code === 'not_found') return null
        throw error
      })
    if (!opened) return null
    const row = await ctx.db.selectFrom('files').select('sha256').where('id', '=', fileId).executeTakeFirstOrThrow()
    return { ...opened, sha256: row.sha256 }
  }
  return {
    async info(fileId) {
      const opened = await open(fileId)
      if (!opened) return null
      return {
        name: opened.info.name,
        mimeType: opened.info.mime,
        size: opened.info.sizeBytes,
        width: opened.info.width,
        height: opened.info.height,
        sha256: opened.sha256,
      }
    },
    async path(fileId) {
      const opened = await open(fileId)
      if (!opened) throw new Error(`File ${fileId} is not available.`)
      return cache.get(opened.sha256, opened.stream)
    },
  }
}
