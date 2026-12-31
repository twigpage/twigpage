import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'

/**
 * Installations have applied every published migration, and `migrate` never runs a file again: a change to one would
 * reach only new installations, and the two would differ from then on. So `migrations/checksums.json` holds the SHA-256
 * of every published file, and `test/db/checksums.test.ts` fails when a file differs from it.
 *
 * `pnpm --filter @twigpage/server run checksums` adds the files that are not listed yet. It never changes an entry.
 */
export const MIGRATIONS = new URL('../db/migrations/', import.meta.url)
export const CHECKSUMS = new URL('checksums.json', MIGRATIONS)

/** A checkout on Windows may turn line ends into CRLF. That changes no statement, so it does not count. */
export const checksumOf = (text: string): string =>
  createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex')

/** The checksum of every migration file in the folder, by name. */
export async function currentChecksums(folder = MIGRATIONS): Promise<Record<string, string>> {
  const names = (await readdir(folder)).filter((name) => name.endsWith('.sql')).sort()
  const sums: Record<string, string> = {}
  for (const name of names) sums[name] = checksumOf(await readFile(new URL(name, folder), 'utf8'))
  return sums
}

export const listedChecksums = async (): Promise<Record<string, string>> =>
  JSON.parse(await readFile(CHECKSUMS, 'utf8')) as Record<string, string>

if (import.meta.main) {
  const listed = await listedChecksums()
  const current = await currentChecksums()
  const added = Object.keys(current).filter((name) => !(name in listed))
  for (const name of added) listed[name] = current[name]!
  const sorted = Object.fromEntries(Object.entries(listed).sort(([a], [b]) => a.localeCompare(b)))
  await writeFile(CHECKSUMS, `${JSON.stringify(sorted, null, 2)}\n`)
  console.log(added.length ? `Added ${added.join(', ')}` : 'Every migration is listed already')
  const changed = Object.keys(listed).filter((name) => current[name] !== listed[name])
  if (changed.length) {
    console.error(
      `Changed or missing, left as they were: ${changed.join(', ')}. A published migration is never edited.`,
    )
    process.exitCode = 1
  }
}
