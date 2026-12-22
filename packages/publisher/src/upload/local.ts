import { mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { checkRelativePath, type UploadTarget } from './target.ts'

/** A folder on this machine, e.g. below the server's export directory. */
export function localTarget(root: string): UploadTarget {
  const base = resolve(root)
  const full = (path: string) => {
    const result = resolve(base, checkRelativePath(path))
    if (!result.startsWith(base + sep)) throw new Error(`Refused a path outside the folder: ${path}`)
    return result
  }
  return {
    async read(path) {
      try {
        return new Uint8Array(await readFile(full(path)))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },
    async write(path, content) {
      const target = full(path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content)
    },
    async rename(from, to) {
      const target = full(to)
      await mkdir(dirname(target), { recursive: true })
      // rename(2) replaces the target in one step.
      await rename(full(from), target)
    },
    async remove(path) {
      await rm(full(path), { force: true })
    },
    async removeEmptyFolder(path) {
      try {
        await rmdir(full(path))
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      }
    },
    async close() {},
  }
}
