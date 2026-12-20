import type { Manifest, SiteFile } from '../types.ts'

export interface UploadPlan {
  /** Files to upload, in order: assets and media, then pages, then navigation and search data. */
  uploads: SiteFile[]
  /** Paths to remove after all uploads: pages first, so no remaining page points at a removed asset. */
  deletions: string[]
  unchanged: number
}

const KIND_ORDER: Record<SiteFile['kind'], number> = { asset: 0, page: 1, meta: 2 }
const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const deletionRank = (path: string) => (/\.html$/i.test(path) ? 0 : /^(assets|media)\//.test(path) ? 2 : 1)

/** Compares the new files with what the target holds, by checksum. */
export function planUpload(files: readonly SiteFile[], remote: Manifest | null): UploadPlan {
  const previous = remote ?? {}
  const current = new Set(files.map((file) => file.path))
  const uploads = files
    .filter((file) => previous[file.path] !== file.sha256)
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || byPath(a.path, b.path))
  const deletions = Object.keys(previous)
    .filter((path) => !current.has(path))
    .sort((a, b) => deletionRank(a) - deletionRank(b) || byPath(a, b))
  return { uploads, deletions, unchanged: files.length - uploads.length }
}
