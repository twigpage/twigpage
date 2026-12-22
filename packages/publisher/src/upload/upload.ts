import type { Manifest, SiteFile } from '../types.ts'
import { planUpload } from './plan.ts'
import { checkRelativePath, eachLimited, type UploadTarget } from './target.ts'

/** Kept on the target, next to the site: what is there, and what a broken-off run may have left half done. */
export const MANIFEST_PATH = '.twigpage-manifest.json'

interface RemoteManifest {
  version: 1
  files: Manifest
  /** Paths being written when the manifest was saved. Their state is unknown after an interruption. */
  pending: string[]
}

/**
 * How the list of files is written to the target. It names every file, also pages that the site itself mentions
 * nowhere, and lies where the web server could deliver it; so the caller can encrypt it.
 */
export interface ManifestCodec {
  encode(json: string): string
  decode(content: string): string
}

export interface UploadOptions {
  codec?: ManifestCodec
  /** Sends every file again, also those whose checksum did not change. */
  full?: boolean
  /** Parallel transfers. Default 4. */
  concurrency?: number
  /** Files per step; after each step the manifest on the target is saved, so a new run resumes there. */
  batchSize?: number
  /** Called after every step with the manifest as it stands on the target. */
  onProgress?: (progress: { uploaded: number; deleted: number; total: number; manifest: Manifest }) => void
}

export interface UploadResult {
  uploaded: number
  deleted: number
  unchanged: number
  manifest: Manifest
}

/** Name a file is written under before it replaces the real one. Fixed per path, so a resumed run overwrites it. */
export function temporaryPath(path: string): string {
  const slash = path.lastIndexOf('/')
  return `${path.slice(0, slash + 1)}.${path.slice(slash + 1)}.tp-upload`
}

const encoder = new TextEncoder()

async function readManifest(
  target: UploadTarget,
  fallback: Manifest | null,
  codec: ManifestCodec | undefined,
): Promise<RemoteManifest> {
  const content = await target.read(MANIFEST_PATH)
  if (!content) return { version: 1, files: { ...(fallback ?? {}) }, pending: [] }
  try {
    const text = new TextDecoder().decode(content)
    const parsed = JSON.parse(codec ? codec.decode(text) : text) as Partial<RemoteManifest>
    if (parsed.version !== 1 || !parsed.files || typeof parsed.files !== 'object') throw new Error('unknown format')
    const files: Manifest = {}
    for (const [path, hash] of Object.entries(parsed.files)) if (typeof hash === 'string') files[path] = hash
    const pending = Array.isArray(parsed.pending)
      ? parsed.pending.filter((p): p is string => typeof p === 'string')
      : []
    return { version: 1, files, pending }
  } catch (error) {
    throw new Error(`The upload manifest on the target is damaged (${MANIFEST_PATH}): ${(error as Error).message}`)
  }
}

async function writeManifest(
  target: UploadTarget,
  manifest: RemoteManifest,
  codec: ManifestCodec | undefined,
): Promise<void> {
  const temporary = temporaryPath(MANIFEST_PATH)
  const json = JSON.stringify(manifest)
  await target.write(temporary, encoder.encode(codec ? codec.encode(json) : json))
  await target.rename(temporary, MANIFEST_PATH)
}

/**
 * Brings the target up to date with the built files. Only changed files are sent, each under a temporary name and
 * then renamed, in the order assets, pages, navigation and search; removed files go last, and after them the folders
 * they left empty. Progress is saved on the target after every step, so a run that breaks off is finished by the
 * next one.
 *
 * `previous` is the manifest of the last successful run, used when the target has no manifest of its own.
 */
export async function upload(
  target: UploadTarget,
  files: readonly SiteFile[],
  previous: Manifest | null,
  options: UploadOptions = {},
): Promise<UploadResult> {
  const concurrency = options.concurrency ?? 4
  const batchSize = Math.max(1, options.batchSize ?? 64)
  for (const file of files) checkRelativePath(file.path)
  const remote = await readManifest(target, previous, options.codec)
  const save = () => writeManifest(target, remote, options.codec)
  // The paths stay known, so that files which are gone from the site are still removed.
  if (options.full) for (const path of Object.keys(remote.files)) remote.files[path] = ''

  // Files of a broken-off step may or may not be in place: send them again, and clear their temporary copies.
  for (const path of remote.pending) {
    delete remote.files[path]
    await target.remove(temporaryPath(checkRelativePath(path)))
  }
  const current = new Set(files.map((file) => file.path))
  const strays = remote.pending.filter((path) => !current.has(path))
  remote.pending = []

  const plan = planUpload(files, remote.files)
  const deletions = [...new Set([...plan.deletions, ...strays])]
  const total = plan.uploads.length + deletions.length
  let uploaded = 0
  let deleted = 0
  const report = () => options.onProgress?.({ uploaded, deleted, total, manifest: { ...remote.files } })

  // Steps never mix kinds: every asset is in place before the first page that uses it.
  const steps: SiteFile[][] = []
  for (const file of plan.uploads) {
    const last = steps.at(-1)
    if (last && last.length < batchSize && last[0]!.kind === file.kind) last.push(file)
    else steps.push([file])
  }
  for (const step of steps) {
    remote.pending = step.map((file) => file.path)
    await save()
    await eachLimited(step, concurrency, async (file) => {
      const temporary = temporaryPath(file.path)
      // Stored files are read only now, a few at a time, and let go after writing.
      const content = file.content ?? (await file.load?.())
      if (!content) throw new Error(`No content for ${file.path}.`)
      await target.write(temporary, content)
      await target.rename(temporary, file.path)
      uploaded++
    })
    for (const file of step) remote.files[file.path] = file.sha256
    remote.pending = []
    await save()
    report()
  }

  for (let i = 0; i < deletions.length; i += batchSize) {
    const step = deletions.slice(i, i + batchSize)
    remote.pending = step
    await save()
    await eachLimited(step, concurrency, async (path) => {
      await target.remove(checkRelativePath(path))
      deleted++
    })
    for (const path of step) delete remote.files[path]
    remote.pending = []
    await save()
    report()
  }
  // Folders that the removals left empty go too, the deepest first, so that a site which is taken away leaves
  // nothing behind. A folder that still holds something stays.
  if (target.removeEmptyFolder) {
    const folders = new Set<string>()
    for (const path of deletions)
      for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) folders.add(path.slice(0, at))
    const depth = (folder: string) => folder.split('/').length
    for (const folder of [...folders].sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : 1)))
      await target.removeEmptyFolder(checkRelativePath(folder))
  }
  if (!steps.length && !deletions.length) await save()
  return { uploaded, deleted, unchanged: plan.unchanged, manifest: { ...remote.files } }
}
